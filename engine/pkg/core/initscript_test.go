package core

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckInitScripts(t *testing.T) {
	const secret = "secretText"
	large := strings.Repeat("x", MaxInitScriptBytes)
	many := make([]InitScript, MaxInitScripts)
	for i := range many {
		many[i] = InitScript{Name: fmt.Sprint(i), Source: "1"}
	}
	for name, c := range map[string]struct {
		scripts []InitScript
		want    string // "" when they are taken
		limit   bool
	}{
		"none":             {},
		"no names":         {scripts: []InitScript{{Source: "1"}, {Source: "1"}}},
		"32":               {scripts: many},
		"33":               {scripts: append(many[:MaxInitScripts:MaxInitScripts], InitScript{Source: secret}), want: "at most 32", limit: true},
		"4 MiB":            {scripts: []InitScript{{Source: large}}},
		"a byte more":      {scripts: []InitScript{{Source: large + "x"}}, want: "4194305 bytes"},
		"16 MiB":           {scripts: []InitScript{{Source: large}, {Source: large}, {Source: large}, {Source: large}}},
		"over 16 MiB":      {scripts: []InitScript{{Source: large}, {Source: large}, {Source: large}, {Source: large}, {Source: "x"}}, want: "16777217 bytes", limit: true},
		"empty":            {scripts: []InitScript{{Source: secret}, {}}, want: "init script 2: the init script is empty"},
		"not UTF-8":        {scripts: []InitScript{{Source: secret + "\xff"}}, want: "not UTF-8"},
		"a long name":      {scripts: []InitScript{{Name: strings.Repeat("é", 128), Source: "1"}}},
		"a name too long":  {scripts: []InitScript{{Name: strings.Repeat("é", 129), Source: secret}}, want: "over 128 characters"},
		"one name, twice":  {scripts: []InitScript{{Name: "a", Source: secret}, {Name: "a", Source: "1"}}, want: `two init scripts are named "a"`},
		"bytes, not runes": {scripts: []InitScript{{Source: strings.Repeat("é", MaxInitScriptBytes/2+1)}}, want: "4194306 bytes"},
	} {
		err := CheckInitScripts(c.scripts)
		if (err == nil) != (c.want == "") || err != nil && !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v, want %q", name, err, c.want)
		}
		if errors.Is(err, ErrInitScriptLimit) != c.limit {
			t.Errorf("%s: a limit's error: %v", name, !c.limit)
		}
		if err != nil && strings.Contains(err.Error(), secret) {
			t.Errorf("%s: the error quotes the script: %v", name, err)
		}
	}
}

func TestReadInitScript(t *testing.T) {
	dir := t.TempDir()
	file := func(name, text string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	const text = "\ufeff\r\nwindow.x = `${1}`\r\n"
	if got, err := ReadInitScript(file("a.js", text)); err != nil || got != text {
		t.Errorf("read %q, %v", got, err)
	}
	if got, err := ReadInitScript(file("full.js", strings.Repeat("x", MaxInitScriptBytes))); err != nil || len(got) != MaxInitScriptBytes {
		t.Errorf("4 MiB: %d bytes, %v", len(got), err)
	}
	// A sparse file far over the limit: it is refused by its size.
	huge := file("huge.js", "")
	if err := os.Truncate(huge, 1<<40); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{
		huge: "the most is",
		file("over.js", strings.Repeat("x", MaxInitScriptBytes+1)): "the most is",
		dir:                        "is not a file",
		filepath.Join(dir, "none"): "no such file",
	} {
		if _, err := ReadInitScript(path); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", path, err, want)
		}
	}
}
