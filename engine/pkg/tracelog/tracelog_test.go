package tracelog

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPathNeedsTheEnvAndAnOutputDir(t *testing.T) {
	t.Setenv(EnvVar, "")
	if p := Path("/out"); p != "" {
		t.Errorf("trace off: Path = %q, want empty", p)
	}
	t.Setenv(EnvVar, "1")
	if p := Path("/out"); p != filepath.Join("/out", "client.log") {
		t.Errorf("trace on: Path = %q", p)
	}
	if p := Path(""); p != "" {
		t.Errorf("no output dir: Path = %q, want empty", p)
	}
}

func TestRedact(t *testing.T) {
	clip := base64.StdEncoding.EncodeToString([]byte("sécret"))
	cases := []struct{ body, mustNot, must string }{
		{`{"text":"1234"}`, "1234", "<redacted, 4 chars>"},
		{`{"actions":[{"type":"key","actions":[{"type":"keyDown","value":"p"},{"type":"keyUp","value":"p"},{"type":"keyDown","value":"i"}]}]}`, `"value":"p"`, `"type":"keyDown"`},
		{`{"content":"` + clip + `","contentType":"plaintext"}`, clip, `"contentType":"plaintext"`},
		{`{"value":["a","b"],"strategy":"id"}`, `"a"`, `"strategy":"id"`},
		{`{"strategy":"id","selector":"Search settings"}`, "<redacted", "Search settings"},
	}
	for _, c := range cases {
		got := Redact([]byte(c.body))
		if strings.Contains(got, c.mustNot) || !strings.Contains(got, c.must) {
			t.Errorf("Redact(%s) = %s; must not contain %q, must contain %q", c.body, got, c.mustNot, c.must)
		}
		if !json.Valid([]byte(got)) {
			t.Errorf("Redact(%s) is not JSON: %s", c.body, got)
		}
	}
	if got := Redact([]byte("not json secret")); strings.Contains(got, "secret") {
		t.Errorf("a non-JSON body was echoed: %s", got)
	}
}

func TestOpenCapsTheFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "client.log")
	l, f := Open(path, 1024)
	if l == nil || f == nil {
		t.Fatal("Open returned nil")
	}
	defer f.Close()
	for i := 0; i < 200; i++ {
		l.Printf("GET /session/x/element [1ms] OK body=%s", strings.Repeat("x", 40))
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Size() > 1024 || fi.Size() == 0 {
		t.Errorf("trace size %d, want 1..1024", fi.Size())
	}
	again, f2 := Open(path, 1024)
	if again == nil {
		t.Fatal("reopening an existing trace failed")
	}
	_ = f2.Close()
	if l, c := Open(filepath.Join(path, "not-a-dir", "x.log"), 1024); l != nil || c != nil {
		t.Error("an unopenable path should give nil, nil")
	}
	Discard().Printf("nothing")
}

func TestRedactTextAndRedactIn(t *testing.T) {
	if got := RedactText("hunter22"); got != "<redacted, 8 chars>" {
		t.Errorf("RedactText = %q", got)
	}
	if got := RedactText(""); got != "<redacted, 0 chars>" {
		t.Errorf("RedactText(empty) = %q", got)
	}
	cases := []struct{ in, secret, want string }{
		{"Entered text: hunter22", "hunter22", "Entered text: <redacted, 8 chars>"},
		// The %q form of a secret with a quote in it is scrubbed as well.
		{`failed to type "pa\"ss"`, `pa"ss`, `failed to type "<redacted, 5 chars>"`},
		{"Type '234'", "234", "Type '<redacted, 3 chars>'"},
		{"Entered text: ", "", "Entered text: "},
		{"", "hunter22", ""},
	}
	for _, c := range cases {
		if got := RedactIn(c.in, c.secret); got != c.want {
			t.Errorf("RedactIn(%q, %q) = %q, want %q", c.in, c.secret, got, c.want)
		}
	}
	// "red" is not looked for inside the placeholder that replaced "Fred".
	if got, want := RedactIn("Fred, red", "Fred", "red"), "<redacted, 4 chars>, <redacted, 3 chars>"; got != want {
		t.Errorf("RedactIn = %q, want %q", got, want)
	}
}

func TestReplaceAlone(t *testing.T) {
	for _, c := range []struct {
		name, in, want string
		texts          []string
	}{
		{"long text everywhere", "user=username", "user=<redacted, 8 chars>", []string{"username"}},
		{"short text in quotes", `Type '12', "12", “12”`, `Type '<redacted, 2 chars>', "<redacted, 2 chars>", “<redacted, 2 chars>”`, []string{"12"}},
		{"short text after a colon and at the end", "unknown key: x", "unknown key: <redacted, 1 chars>", []string{"x"}},
		{"short text in brackets and before punctuation", "12: (12) [12]; 12, 12.", "<redacted, 2 chars>: (<redacted, 2 chars>) [<redacted, 2 chars>]; <redacted, 2 chars>, <redacted, 2 chars>.", []string{"12"}},
		{"short text inside a word", "id=username at 112 and 120", "id=username at 112 and 120", []string{"er", "12"}},
		{"the whole message", "a", "<redacted, 1 chars>", []string{"a"}},
		{"an article", "a field took a", "<redacted, 1 chars> field took <redacted, 1 chars>", []string{"a"}},
		{"a full stop", "Type '.' failed.", "Type '<redacted, 1 chars>' failed.", []string{"."}},
		{"a space", "a ' ' b ", "a '<redacted, 1 chars>' b ", []string{" "}},
		{"a space at the ends", " ", " ", []string{" "}},
		{"text as Go quotes it", `"\n" and "\"1"`, `"<redacted, 1 chars>" and "<redacted, 2 chars>"`, []string{"\n", `"1`}},
		{"the longest first", "shift+a, a", "<redacted, 7 chars>, <redacted, 1 chars>", []string{"a", "shift+a"}},
		{"a placeholder is left whole", "<redacted, 1 chars> 1 chars", "<redacted, 1 chars> <redacted, 1 chars> chars", []string{"1"}},
		{"long text like a placeholder's", "redacted <redacted, 9 chars>", "<redacted, 8 chars> <redacted, 9 chars>", []string{"redacted"}},
		{"an emoji", "key 😀", "key <redacted, 1 chars>", []string{"😀"}},
		{"bytes that are no text", "\xff 12 \xff", "\xff <redacted, 2 chars> \xff", []string{"12"}},
		{"no text", "a message", "a message", []string{""}},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := ReplaceAlone(c.in, c.texts...)
			if got != c.want {
				t.Errorf("ReplaceAlone(%q, %q) = %q, want %q", c.in, c.texts, got, c.want)
			}
			if again := ReplaceAlone(got, c.texts...); again != got {
				t.Errorf("the second time: %q", again)
			}
		})
	}
	if got, want := RedactIn("<redacted, 4 chars> redacted", "redacted"), "<redacted, 4 chars> <redacted, 8 chars>"; got != want {
		t.Errorf("RedactIn = %q, want %q", got, want)
	}
}
