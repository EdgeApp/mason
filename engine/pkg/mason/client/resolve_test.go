package client

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/config"
)

// resolveFixture is a home with two targets, jack3 the builds default.
func resolveFixture(t *testing.T) (home string, env map[string]string, opts func(Options) Options) {
	t.Helper()
	home = t.TempDir()
	env = map[string]string{}
	f := &config.File{
		Defaults: config.Defaults{Test: "bern", Builds: "jack3"},
		Targets: map[string]config.Target{
			"jack3": {URL: "https://jack3:9300", Pin: "sha256//j", Key: "kj", KeyID: "j"},
			"bern":  {URL: "https://bern:9300", Key: "kb", KeyID: "b"},
		},
	}
	if err := config.Save(config.Path(func(string) string { return "" }, home), f); err != nil {
		t.Fatal(err)
	}
	return home, env, func(o Options) Options {
		o.Home = home
		o.Getenv = func(k string) string { return env[k] }
		return o
	}
}

func TestResolveRulesInOrder(t *testing.T) {
	home, env, opts := resolveFixture(t)
	keyFile := filepath.Join(home, "key")
	if err := os.WriteFile(keyFile, []byte(" kf\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Everything is set: --data beats it all.
	env["MASON_TARGET"] = "bern"
	env["MASON_URL"] = "https://env:1"
	env["MASON_API_KEY"] = "ke"
	env["MASON_PIN"] = "sha256//e"
	all := Options{Data: "rel/data", URL: "https://u:2", KeyFile: keyFile, Pin: "sha256//p", Target: "jack3"}
	cwd, _ := os.Getwd()
	steps := []struct {
		drop func(*Options)
		want Endpoint
	}{
		{func(*Options) {}, Endpoint{Data: filepath.Join(cwd, "rel/data"), Rule: 1}},
		{func(o *Options) { o.Data = "" }, Endpoint{URL: "https://u:2", Pin: "sha256//p", Key: "kf", Rule: 2}},
		{func(o *Options) { o.URL = "" }, Endpoint{URL: "https://jack3:9300", Pin: "sha256//p", Key: "kf", Target: "jack3", Rule: 3}},
		{func(o *Options) { o.Target, o.KeyFile, o.Pin = "", "", "" }, Endpoint{URL: "https://bern:9300", Key: "kb", Target: "bern", Rule: 3}},
		{func(*Options) { delete(env, "MASON_TARGET") }, Endpoint{URL: "https://env:1", Pin: "sha256//e", Key: "ke", Rule: 4}},
		{func(*Options) { delete(env, "MASON_URL") }, Endpoint{URL: "https://jack3:9300", Pin: "sha256//j", Key: "kj", Target: "jack3", Rule: 5}},
	}
	o := all
	for i, s := range steps {
		s.drop(&o)
		got, err := Resolve(opts(o))
		if err != nil || got != s.want {
			t.Errorf("step %d: %+v, %v, want %+v", i+1, got, err, s.want)
		}
		if got.HTTPS() != (s.want.Data == "") {
			t.Errorf("step %d: HTTPS = %v", i+1, got.HTTPS())
		}
	}
	// No default: the control socket of ~/.mason.
	if err := os.Remove(filepath.Join(home, ".mason", "config.json")); err != nil {
		t.Fatal(err)
	}
	got, err := Resolve(opts(Options{}))
	if err != nil || got != (Endpoint{Data: filepath.Join(home, ".mason"), Rule: 6}) {
		t.Errorf("rule 6: %+v, %v", got, err)
	}
	// With no environment reader at all.
	if got, err := Resolve(Options{Home: home}); err != nil || got.Rule != 6 {
		t.Errorf("nil Getenv: %+v, %v", got, err)
	}
}

func TestResolveRefusals(t *testing.T) {
	home, env, opts := resolveFixture(t)
	for _, c := range []struct {
		o    Options
		env  map[string]string
		want string
	}{
		{Options{Target: "jack3/node1"}, nil, `target "jack3/node1": a node is only for test-device commands`},
		{Options{}, map[string]string{"MASON_TARGET": "bern/x"}, "a node is only for test-device commands"},
		{Options{Target: "nope"}, nil, `no target "nope"; the targets are bern, jack3`},
		{Options{URL: "https://u"}, nil, "Give an API key with --key-file or MASON_API_KEY"},
		{Options{URL: "https://u", KeyFile: filepath.Join(home, "missing")}, nil, "no such file"},
		{Options{Target: "bern", KeyFile: filepath.Join(home, "missing")}, nil, "no such file"},
		{Options{}, map[string]string{"MASON_URL": "https://u"}, "MASON_URL needs MASON_API_KEY"},
	} {
		for k := range env {
			delete(env, k)
		}
		for k, v := range c.env {
			env[k] = v
		}
		if _, err := Resolve(opts(c.o)); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%+v %v: %v, want %q", c.o, c.env, err, c.want)
		}
	}
	// MASON_TARGET beats the default.
	for k := range env {
		delete(env, k)
	}
	env["MASON_TARGET"] = "bern"
	if got, _ := Resolve(opts(Options{})); got.Target != "bern" {
		t.Errorf("MASON_TARGET: %+v", got)
	}
	// No targets at all.
	empty := t.TempDir()
	if _, err := Resolve(Options{Target: "x", Home: empty}); err == nil || !strings.Contains(err.Error(), "there are no targets; sign in with mason login") {
		t.Errorf("no targets: %v", err)
	}
	// A config.json mason refuses fails the target rules, and rule 5's look.
	path := filepath.Join(home, ".mason", "config.json")
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	delete(env, "MASON_TARGET")
	for _, o := range []Options{{Target: "bern"}, {}} {
		if _, err := Resolve(opts(o)); err == nil || !strings.Contains(err.Error(), "readable by others") {
			t.Errorf("%+v with an open config: %v", o, err)
		}
	}
	// MASON_CONFIG names another file.
	env["MASON_CONFIG"] = filepath.Join(empty, "c.json")
	if got, err := Resolve(opts(Options{})); err != nil || got.Rule != 6 {
		t.Errorf("MASON_CONFIG: %+v, %v", got, err)
	}
}

func TestKeyFromAndDataDir(t *testing.T) {
	getenv := func(k string) string { return map[string]string{"MASON_API_KEY": "env"}[k] }
	if k, err := KeyFrom("", getenv); err != nil || k != "env" {
		t.Errorf("KeyFrom env = %q, %v", k, err)
	}
	if d, err := DataDir("/a/../b", "/h"); err != nil || d != "/b" {
		t.Errorf("DataDir = %s, %v", d, err)
	}
	if d, _ := DataDir("", "/h"); d != "/h/.mason" {
		t.Errorf("DataDir default = %s", d)
	}
}
