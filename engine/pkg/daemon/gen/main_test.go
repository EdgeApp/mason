package main

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func sampleCommands(t *testing.T) []Command {
	t.Helper()
	cmds := []Command{
		{Name: "addMedia", Fields: []Field{{Key: "files", GoType: "[]string", TSType: "string[]"}}},
		{Name: "runScript", Scalar: "script", Fields: []Field{
			{Key: "script", GoType: "string", TSType: "string"}, {Key: "file", GoType: "string", TSType: "string", Doc: "Script filename"},
		}},
		{Name: "takeScreenshot", Scalar: "path", Fields: []Field{{Key: "path", GoType: "string", TSType: "string"}}},
		{Name: "tapOn", Scalar: "text", Fields: []Field{{Key: "text", GoType: "string", TSType: "string"}}},
		{Name: "retry", Fields: []Field{{Key: "file", GoType: "string", TSType: "string"}}},
	}
	for i := range cmds {
		if err := markFiles(&cmds[i]); err != nil {
			t.Fatal(err)
		}
	}
	return cmds
}

func TestMarkFiles(t *testing.T) {
	cmds := sampleCommands(t)
	if cmds[0].BareField != "files" || !cmds[0].Fields[0].Path {
		t.Fatalf("addMedia: %+v", cmds[0])
	}
	if cmds[1].BareField != "script" || cmds[1].Fields[0].PathSuffix != ".js" || cmds[1].Fields[1].PathSuffix != ".js" {
		t.Fatalf("runScript: %+v", cmds[1])
	}
	if !cmds[2].Fields[0].Output || cmds[3].Fields[0].Path || cmds[3].BareField != "text" {
		t.Fatalf("takeScreenshot/tapOn: %+v %+v", cmds[2], cmds[3])
	}
	if !cmds[4].Fields[0].Flow || cmds[4].Fields[0].Path || cmds[4].BareField != "" {
		t.Fatalf("retry: %+v", cmds[4])
	}
	// A marked field the command lacks is an error (an upstream rename).
	if err := markFiles(&Command{Name: "addMedia"}); err == nil {
		t.Fatal("expected an error for a missing marked field")
	}
}

func TestRenderFileMarks(t *testing.T) {
	cmds := sampleCommands(t)
	goSrc := string(renderGoSource(cmds))
	for _, want := range []string{
		`BareField: "files"`,
		`{Key: "files", Type: "[]string", Doc: "", Path: true}`,
		`Path: true, PathSuffix: ".js"`,
		`{Key: "path", Type: "string", Doc: "", Output: true}`,
		"\tBareField string\n",
		"\tPathSuffix string\n",
		`{Key: "file", Type: "string", Doc: "", Flow: true}`,
		"\tFlow bool\n",
	} {
		if !strings.Contains(goSrc, want) {
			t.Errorf("Go output lacks %q", want)
		}
	}
	ts := string(renderTS(cmds, "../types"))
	for _, want := range []string{
		"bareField: 'files'",
		"files: { files: { kind: 'path' } }",
		"files: { script: { kind: 'path', suffix: '.js' }, file: { kind: 'path', suffix: '.js' } }",
		"files: { path: { kind: 'output' } }",
		"bareField: 'text', valueLess: false",
		"export interface FileMark",
		"files: { file: { kind: 'flow' } }",
	} {
		if !strings.Contains(ts, want) {
			t.Errorf("TS output lacks %q", want)
		}
	}
	md := string(renderMD(cmds))
	for _, want := range []string{
		"A file on the caller's machine: uploaded to a hub.",
		"Script filename A file when the value ends in `.js`: uploaded to a hub.",
		"Written on the device's host: fetched back from a hub.",
		"A flow file on the caller's machine: packed with its references and sent to a hub as a bundle.",
	} {
		if !strings.Contains(md, want) {
			t.Errorf("Markdown output lacks %q", want)
		}
	}
}

// maestro-d: the AI checks' docs come from overrides, and their thresholds
// are a TypeScript type of the client's own.
func TestAIOverridesAndThresholdsType(t *testing.T) {
	for _, name := range []string{"assertWithAI", "assertNoDefectsWithAI"} {
		c := Command{Name: name, Doc: "Uses AI."}
		commandOverrides[name](&c)
		if !strings.Contains(c.Doc, "assertWithAI") && !strings.Contains(c.Doc, "Jev") {
			t.Fatalf("%s doc: %q", name, c.Doc)
		}
	}
	for _, g := range []string{"AIThresholds", "*AIThresholds"} {
		if got := tsType(g); got != "AIThresholds" {
			t.Fatalf("tsType(%s) = %s", g, got)
		}
	}
}

// maestro-d: grantPermissions documents the browser's permission names.
func TestGrantPermissionsOverride(t *testing.T) {
	c := Command{Name: "grantPermissions", Doc: "Grants browser permissions."}
	commandOverrides["grantPermissions"](&c)
	for _, s := range []string{"clipboard-read", "clipboardReadWrite", "clipboardSanitizedWrite", "origin"} {
		if !strings.Contains(c.Doc, s) {
			t.Errorf("doc lacks %s: %q", s, c.Doc)
		}
	}
}

// Mason: both TypeScript tables are generated, each importing its own
// client types, and -check fails when either is stale.
func TestOutputsAndCheck(t *testing.T) {
	root := filepath.Join(t.TempDir(), "engine")
	cmds := sampleCommands(t)
	files := outputs(root, cmds)
	maestroD := filepath.Join(root, "npm", "maestro-d", "src", "generated", "commands.ts")
	mason := filepath.Join(filepath.Dir(root), "types", "mason", "testing", "commands.ts")
	if !strings.Contains(string(files[maestroD]), "from '../types'") {
		t.Errorf("maestro-d's table should import ../types:\n%.200s", files[maestroD])
	}
	if !strings.Contains(string(files[mason]), "from './types'") {
		t.Errorf("mason-types' table should import ./types:\n%.200s", files[mason])
	}
	if len(files) != 4 {
		t.Fatalf("outputs = %d files, want 4", len(files))
	}
	// maestro-d's fork marker stays in its own table and leaves Mason's.
	marked := append(slices.Clone(cmds), Command{Name: "openLink", Doc: "Opens a link (maestro-d).",
		Fields: []Field{{Key: "appId", GoType: "string", TSType: "string", Doc: "AppID is the app (maestro-d). Others ignore it."}}})
	marks := outputs(root, marked)
	if !strings.Contains(string(marks[maestroD]), "AppID is the app (maestro-d). Others") {
		t.Errorf("maestro-d's table lost its fork marker:\n%s", marks[maestroD])
	}
	if m := string(marks[mason]); strings.Contains(m, "maestro-d") ||
		!strings.Contains(m, "AppID is the app. Others ignore it.") || !strings.Contains(m, "Opens a link.") {
		t.Errorf("mason-types' table keeps the fork marker:\n%s", m)
	}
	if marked[len(marked)-1].Fields[0].Doc != "AppID is the app (maestro-d). Others ignore it." {
		t.Error("masonDocs changed the caller's commands")
	}

	var out, errOut bytes.Buffer
	if stale, err := writeOutputs(files, true, &out, &errOut); err != nil || !stale {
		t.Fatalf("check before writing: stale=%v err=%v, want stale", stale, err)
	}
	if stale, err := writeOutputs(files, false, &out, &errOut); err != nil || stale {
		t.Fatalf("write: stale=%v err=%v", stale, err)
	}
	if !strings.Contains(out.String(), "wrote "+mason) {
		t.Errorf("write output lacks %s:\n%s", mason, out.String())
	}
	errOut.Reset()
	if stale, err := writeOutputs(files, true, &out, &errOut); err != nil || stale {
		t.Fatalf("check after writing: stale=%v err=%v (%s)", stale, err, errOut.String())
	}
	for _, path := range []string{maestroD, mason} {
		if err := os.WriteFile(path, []byte("// edited\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		errOut.Reset()
		stale, err := writeOutputs(files, true, &out, &errOut)
		if err != nil || !stale || errOut.String() != "stale: "+path+"\n" {
			t.Errorf("check with %s edited: stale=%v err=%v stderr=%q", path, stale, err, errOut.String())
		}
		if err := os.WriteFile(path, files[path], 0o644); err != nil {
			t.Fatal(err)
		}
	}
	blocked := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(blocked, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := writeOutputs(map[string][]byte{filepath.Join(blocked, "x", "out.ts"): nil}, false, &out, &errOut); err == nil {
		t.Error("writing under a file should fail")
	}
	if _, err := writeOutputs(map[string][]byte{blocked + "/": nil}, false, &out, &errOut); err == nil {
		t.Error("writing a directory path should fail")
	}
}
