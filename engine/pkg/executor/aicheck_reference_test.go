package executor

import (
	"bytes"
	"context"
	"encoding/base64"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/aicheck/aichecktest"
)

// claudeImageGrays returns the top-left grey of each image a recorded Claude
// request carried, in order.
func claudeImageGrays(t *testing.T, r aichecktest.Request) []uint8 {
	t.Helper()
	var out []uint8
	for _, c := range r.Body["messages"].([]any)[0].(map[string]any)["content"].([]any) {
		m := c.(map[string]any)
		if m["type"] != "image" {
			continue
		}
		raw, _ := base64.StdEncoding.DecodeString(m["source"].(map[string]any)["data"].(string))
		img, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		g, _, _, _ := img.At(0, 0).RGBA()
		out = append(out, uint8(g>>8))
	}
	return out
}

// U17, U22: a reference relative to the flow directory, named through a
// variable, is read there and sent first; Jev is skipped as unsupported.
func TestAICheck_ReferenceResolvesInTheFlowDir(t *testing.T) {
	flowDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(flowDir, "refs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(flowDir, "refs", "settings"), solidPNG(t, 60), 0o644); err != nil {
		t.Fatal(err)
	}
	fake := aichecktest.New(t, map[string]aichecktest.Answer{
		aicheck.ModelJev:   {Noul: aichecktest.Noul(0.95)},
		aicheck.ModelHaiku: {Verdict: aicheck.Pass, Confidence: 0.9, InputTokens: 900, OutputTokens: 40},
	})
	d := newShotDriver("android")
	d.frames = [][]byte{solidPNG(t, 200)}
	s, _ := aiSessionWith(t, fake, d, SessionConfig{FlowDir: flowDir, Env: map[string]string{"REF": "refs/settings"}})
	// The path is used as given: no ".png" is added.
	out := s.Execute(context.Background(), mustStep(t, "assertWithAI:\n  assertion: the same rows\n  reference: ${REF}"))
	res, _ := out.Data.(*aicheck.Result)
	if !out.Success || res == nil || res.Verdict != aicheck.Pass || res.Model != aicheck.ModelHaiku {
		t.Fatalf("%+v", out)
	}
	if e := res.Escalations[0]; e.Model != aicheck.ModelJev || e.Reason != aicheck.ReasonUnsupported || e.CostUSD != 0 {
		t.Fatalf("first escalation %+v", e)
	}
	reqs := fake.Requests()
	if len(reqs) != 1 || reqs[0].Model != aicheck.ModelHaiku {
		t.Fatalf("models %v", fake.Models())
	}
	if g := claudeImageGrays(t, reqs[0]); len(g) != 2 || g[0] != 60 || g[1] != 200 {
		t.Fatalf("images sent %v, want the reference (60) then the screen (200)", g)
	}
}

// U20, U21, U22: a reference that is not an image, is missing, is not a
// file, or escapes the flow directory and the project root fails the step
// USAGE before any screenshot is taken.
func TestAICheck_BadReferenceIsUsage(t *testing.T) {
	flowDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(flowDir, "notes.png"), []byte("not an image"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(flowDir, "dir.png"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		ref, want string
		shots     int32
	}{
		{"missing.png", `reference "missing.png": no such file`, 0},
		{"dir.png", `reference "dir.png"`, 0},
		{"../../../../../../../../escape.png", `assertWithAI: reference "../../../../../../../../escape.png" escapes the workspace (path traversal not allowed)`, 0},
		{"notes.png", aicheck.ErrBadReference.Error(), 0},
	} {
		step := "assertWithAI:\n  assertion: x\n  reference: " + tc.ref
		fake := aichecktest.New(t, map[string]aichecktest.Answer{})
		d := newShotDriver("ios")
		s, _ := aiSessionWith(t, fake, d, SessionConfig{FlowDir: flowDir})
		// The check alone: the captures it took (the session adds a failure
		// screenshot of its own).
		if r := s.fr.executeAICheck(mustStep(t, step)); r.Success || d.shots.Load() != tc.shots {
			t.Errorf("%s: %+v after %d shots, want %d", tc.ref, r, d.shots.Load(), tc.shots)
		}
		out := s.Execute(context.Background(), mustStep(t, step))
		if out.Success || out.Code != codeUsage || !strings.Contains(out.Message, tc.want) || strings.Contains(out.Message, "screenshot path") {
			t.Errorf("%s: %+v", tc.ref, out)
		}
		if len(fake.Requests()) != 0 {
			t.Errorf("%s: %d requests", tc.ref, len(fake.Requests()))
		}
	}
}

// A reference named through a variable that is not set, or is set to
// nothing, fails the step USAGE before any screenshot or request: run
// without it, a comparison would be judged on the screen alone.
func TestAICheck_ReferenceEmptyAfterExpansionIsUsage(t *testing.T) {
	for _, tc := range []struct {
		name string
		env  map[string]string
	}{
		{"undefined", nil},
		{"empty", map[string]string{"REF": ""}},
	} {
		fake := aichecktest.New(t, map[string]aichecktest.Answer{
			aicheck.ModelJev: {Noul: aichecktest.Noul(0.95)},
		})
		d := newShotDriver("android")
		d.frames = [][]byte{solidPNG(t, 200)}
		s, _ := aiSessionWith(t, fake, d, SessionConfig{FlowDir: t.TempDir(), Env: tc.env})
		out := s.Execute(context.Background(), mustStep(t, "assertWithAI:\n  assertion: the same rows as the reference\n  reference: ${REF}"))
		want := `assertWithAI: reference "${REF}" is empty after variable expansion`
		if out.Success || out.Code != codeUsage || !strings.Contains(out.Message, want) {
			t.Errorf("%s: %+v", tc.name, out)
		}
		if len(fake.Requests()) != 0 {
			t.Errorf("%s: %d requests", tc.name, len(fake.Requests()))
		}
	}
}
