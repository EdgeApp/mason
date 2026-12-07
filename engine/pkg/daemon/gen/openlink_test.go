package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// openLink's executor-set DefaultAppID (yaml:"-") stays out of every
// generated table, beside the appId callers set.
func TestGeneratedOpenLinkParams(t *testing.T) {
	for _, path := range []string{
		filepath.Join("..", "..", "..", "npm", "maestro-d", "src", "generated", "commands.ts"),
		filepath.Join("..", "..", "..", "..", "types", "mason", "testing", "commands.ts"),
	} {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		src := string(data)
		start := strings.Index(src, "export interface OpenLinkParams {")
		if start < 0 {
			t.Fatalf("%s: no OpenLinkParams", path)
		}
		block := src[start : start+strings.Index(src[start:], "\n}")]
		if !strings.Contains(block, "  appId?: string") {
			t.Errorf("%s: OpenLinkParams lacks appId:\n%s", path, block)
		}
		if strings.Contains(strings.ToLower(block), "defaultappid") {
			t.Errorf("%s: OpenLinkParams exposes DefaultAppID:\n%s", path, block)
		}
	}
	data, err := os.ReadFile(filepath.Join("..", "commands_gen.go"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(data)), "defaultappid") {
		t.Error("commands_gen.go names DefaultAppID")
	}
}
