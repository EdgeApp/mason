package aicheck_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/png"
	"reflect"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/aicheck"
	"github.com/devicelab-dev/maestro-runner/pkg/aicheck/aichecktest"
)

// claudeContent is the user content of a recorded Claude request.
func claudeContent(r aichecktest.Request) []map[string]any {
	var out []map[string]any
	for _, c := range r.Body["messages"].([]any)[0].(map[string]any)["content"].([]any) {
		out = append(out, c.(map[string]any))
	}
	return out
}

func imageSize(t *testing.T, block map[string]any) (int, int) {
	t.Helper()
	raw, _ := base64.StdEncoding.DecodeString(block["source"].(map[string]any)["data"].(string))
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	return cfg.Width, cfg.Height
}

// U16: a check with a reference sends the comparison prompt and, in order,
// the "Reference image:" text, the reference, the "Current screen:" text,
// the capture and the statement; each image is fitted on its own.
func TestReferenceRequestShape(t *testing.T) {
	fake := aichecktest.New(t, map[string]A{aicheck.ModelHaiku: {Verdict: aicheck.Pass, Confidence: 0.9}})
	ref := pngOf(2000, 4000)
	if _, err := checker(fake, both).Check(context.Background(), screen, aicheck.Request{Assertion: "the same rows", Reference: ref}); err != nil {
		t.Fatal(err)
	}
	r := fake.Requests()[0]
	system, _ := r.Body["system"].(string)
	if system == "" || system == claudeSystemOf(t) {
		t.Fatalf("system prompt is not the comparison prompt: %q", system)
	}
	c := claudeContent(r)
	var kinds []string
	for _, b := range c {
		if b["type"] == "text" {
			kinds = append(kinds, b["text"].(string))
		} else {
			kinds = append(kinds, b["type"].(string))
		}
	}
	want := []string{"Reference image:", "image", "Current screen:", "image", "Statement: the same rows"}
	if !reflect.DeepEqual(kinds, want) {
		t.Fatalf("content %v", kinds)
	}
	// The 2000×4000 reference is fitted within Claude's size (758×1516, its
	// 1:2 aspect kept); the 400×800 capture is sent as it is.
	if w, h := imageSize(t, c[1]); h != 2*w || h > 1568 || w*h > 1_150_000 || w < 700 {
		t.Fatalf("reference sent %dx%d", w, h)
	}
	if w, h := imageSize(t, c[3]); w != 400 || h != 800 {
		t.Fatalf("capture sent %dx%d", w, h)
	}
}

// claudeSystemOf is the system prompt a check without a reference sends.
func claudeSystemOf(t *testing.T) string {
	t.Helper()
	fake := aichecktest.New(t, map[string]A{aicheck.ModelHaiku: {Verdict: aicheck.Pass, Confidence: 0.9}})
	check(t, checker(fake, aicheck.Keys{Anthropic: fakeAnthropicKey}), aicheck.Request{})
	s, _ := fake.Requests()[0].Body["system"].(string)
	return s
}

// U17: Jev is never asked with a reference; the first escalation records
// it as unsupported at no cost, and the waterfall stops at the first
// confident Claude stage.
func TestReferenceSkipsJev(t *testing.T) {
	fake := aichecktest.New(t, map[string]A{
		aicheck.ModelJev:    {Noul: aichecktest.Noul(0.95)},
		aicheck.ModelHaiku:  {Verdict: aicheck.Pass, Confidence: 0.5},
		aicheck.ModelSonnet: {Verdict: aicheck.Fail, Confidence: 0.9, Observed: "a toggle differs", InputTokens: 1000, OutputTokens: 50},
		aicheck.ModelOpus:   {Verdict: aicheck.Pass, Confidence: 0.9},
	})
	res := check(t, checker(fake, both), aicheck.Request{Reference: pngOf(400, 800)})
	if res.Verdict != aicheck.Fail || res.Model != aicheck.ModelSonnet || res.Observed != "a toggle differs" {
		t.Fatalf("%+v", res)
	}
	if !reflect.DeepEqual(fake.Models(), []string{aicheck.ModelHaiku, aicheck.ModelSonnet}) {
		t.Fatalf("asked %v", fake.Models())
	}
	e := res.Escalations[0]
	if e.Model != aicheck.ModelJev || e.Reason != aicheck.ReasonUnsupported || e.CostUSD != 0 || e.Verdict != "" || len(res.Escalations) != 3 {
		t.Fatalf("%+v", res.Escalations)
	}
}

// U18: the budget estimate counts both images: a budget between the
// one-image and the two-image Haiku estimate stops a reference check at
// Haiku while the same check without a reference calls it.
func TestReferenceBudgetCountsBothImages(t *testing.T) {
	// 400×800: 426 tokens an image, 800 for the prompt, 2048 out at most.
	price := aicheck.Prices[aicheck.ModelHaiku]
	one := (float64(400*800/750+800)*price.InputPerMTok + 2048*price.OutputPerMTok) / 1e6
	two := (float64(2*(400*800/750)+800)*price.InputPerMTok + 2048*price.OutputPerMTok) / 1e6
	budget := (one + two) / 2
	answers := map[string]A{aicheck.ModelHaiku: {Verdict: aicheck.Pass, Confidence: 0.9}}
	keys := aicheck.Keys{Anthropic: fakeAnthropicKey}

	fake := aichecktest.New(t, answers)
	res := check(t, checker(fake, keys), aicheck.Request{BudgetUSD: budget, Reference: pngOf(400, 800)})
	if len(fake.Requests()) != 0 || res.Verdict != aicheck.Unsure {
		t.Fatalf("%+v asked %v", res, fake.Models())
	}
	if e := res.Escalations[1]; e.Model != aicheck.ModelHaiku || e.Reason != aicheck.ReasonBudget {
		t.Fatalf("%+v", res.Escalations)
	}

	fake = aichecktest.New(t, answers)
	if res := check(t, checker(fake, keys), aicheck.Request{BudgetUSD: budget}); res.Model != aicheck.ModelHaiku {
		t.Fatalf("%+v", res)
	}
}

// U19: without a reference the request is the one-image request: the image
// and the statement, under the screen-alone prompt.
func TestNoReferenceRequestUnchanged(t *testing.T) {
	fake := aichecktest.New(t, map[string]A{aicheck.ModelHaiku: {Verdict: aicheck.Pass, Confidence: 0.9}})
	check(t, checker(fake, aicheck.Keys{Anthropic: fakeAnthropicKey}), aicheck.Request{})
	c := claudeContent(fake.Requests()[0])
	if len(c) != 2 || c[0]["type"] != "image" || c[1]["text"] != "Statement: A sign-in form is on screen" {
		t.Fatalf("%v", c)
	}
	s, _ := fake.Requests()[0].Body["system"].(string)
	if !bytes.HasPrefix([]byte(s), []byte("You judge whether a statement is true of a screenshot")) {
		t.Fatalf("system %q", s)
	}
}

// U20: a reference that is not an image is ErrBadReference, before any
// model is asked.
func TestBadReference(t *testing.T) {
	fake := aichecktest.New(t, map[string]A{})
	// A GIF decodes once its decoder is registered, as in this test binary,
	// but is not a PNG or JPEG.
	var gifRef bytes.Buffer
	if err := gif.Encode(&gifRef, image.NewPaletted(image.Rect(0, 0, 4, 4), color.Palette{color.White}), nil); err != nil {
		t.Fatal(err)
	}
	var pngRef bytes.Buffer
	if err := png.Encode(&pngRef, image.NewRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	truncated := pngRef.Bytes()[:pngRef.Len()/2]
	for _, ref := range [][]byte{[]byte("not an image"), {}, gifRef.Bytes(), truncated} {
		_, err := checker(fake, both).Check(context.Background(), screen, aicheck.Request{Assertion: "x", Reference: ref})
		if !errors.Is(err, aicheck.ErrBadReference) {
			t.Fatalf("%q: %v", ref, err)
		}
		var req aicheck.Request
		if err := req.SetReference(ref); !errors.Is(err, aicheck.ErrBadReference) || req.Reference != nil {
			t.Fatalf("SetReference(%q): %v, Reference %v", ref, err, req.Reference)
		}
	}
	req := aicheck.Request{Assertion: "x"}
	if err := req.SetReference(pngRef.Bytes()); err != nil || !bytes.Equal(req.Reference, pngRef.Bytes()) {
		t.Fatalf("a PNG reference: %v", err)
	}
	if len(fake.Requests()) != 0 {
		t.Fatal(fake.Models())
	}
}

// A reference whose header claims more pixels than the cap is refused from
// the header, before its pixel buffer is allocated: this one, decoded,
// would need about 40 GB.
func TestOversizedReference(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	ref := buf.Bytes()
	// IHDR's data is bytes 16–28 (width, height, ...); its CRC, over the
	// chunk type and data, follows at 29.
	binary.BigEndian.PutUint32(ref[16:], 100_000)
	binary.BigEndian.PutUint32(ref[20:], 100_000)
	binary.BigEndian.PutUint32(ref[29:], crc32.ChecksumIEEE(ref[12:29]))
	var req aicheck.Request
	err := req.SetReference(ref)
	if !errors.Is(err, aicheck.ErrBadReference) || !strings.Contains(err.Error(), "100000x100000") {
		t.Fatalf("SetReference: %v", err)
	}
	fake := aichecktest.New(t, map[string]A{})
	if _, err := checker(fake, both).Check(context.Background(), screen, aicheck.Request{Assertion: "x", Reference: ref}); !errors.Is(err, aicheck.ErrBadReference) {
		t.Fatalf("Check: %v", err)
	}
	if len(fake.Requests()) != 0 {
		t.Fatal(fake.Models())
	}
}
