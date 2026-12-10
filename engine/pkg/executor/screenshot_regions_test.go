package executor

import (
	"bytes"
	"image"
	imagecolor "image/color"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func writeReference(t *testing.T, dir string, data []byte) string {
	t.Helper()
	reference := filepath.Join(dir, "reference.png")
	if err := os.WriteFile(reference, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return reference
}

// U5/U10: a regions comparison counts the kept pixels only and reports the
// boxes it applied, element masks last.
func TestAssertScreenshotRegions(t *testing.T) {
	dir := t.TempDir()
	writeReference(t, dir, tenByTen(t))
	// Pixel (9,0) differs: inside the excluded top row.
	fr := screenshotRunner(dir, tenByTen(t, image.Pt(9, 0)))

	result := fr.executeAssertScreenshot(&flow.AssertScreenshotStep{
		Path: "reference", ThresholdPercentage: 100, CaptureOut: "capture",
		Regions: &flow.Regions{Exclude: []flow.Box{{X: 0, Y: 0, Width: 10, Height: 1}}},
		Mask:    []flow.Selector{{ID: "found"}},
	})
	if !result.Success {
		t.Fatalf("an excluded difference should pass: %s", result.Message)
	}
	outcome := result.Data.(core.ScreenshotOutcome)
	// The element's 2x2 points on the 5x5 screen are 4x4 pixels, 3 of whose
	// rows are not already in the excluded row: 100 - 10 - 12 kept.
	if outcome.TotalPixels != 78 || outcome.DifferingPixels != 0 || outcome.MatchPercentage != 100 {
		t.Errorf("outcome = %+v", outcome)
	}
	want := &flow.Regions{
		Include: []flow.Box{},
		Exclude: []flow.Box{{X: 0, Y: 0, Width: 10, Height: 1}, {X: 0, Y: 0, Width: 4, Height: 4}},
	}
	if !reflect.DeepEqual(outcome.AppliedRegions, want) {
		t.Errorf("appliedRegions = %+v, want %+v", outcome.AppliedRegions, want)
	}

	// Kept to the bottom half, a difference in the top half passes too.
	result = fr.executeAssertScreenshot(&flow.AssertScreenshotStep{
		Path: "reference", ThresholdPercentage: 100,
		Regions: &flow.Regions{Include: []flow.Box{{X: 0, Y: 5, Width: 10, Height: 5}}},
	})
	if !result.Success {
		t.Errorf("a difference outside the include box should pass: %s", result.Message)
	}
	if _, raw := result.Data.([]byte); !raw {
		t.Errorf("without captureOut or requireBaseline the data stays the raw PNG: %#v", result.Data)
	}

	// The same difference kept fails, counted over the kept pixels.
	result = fr.executeAssertScreenshot(&flow.AssertScreenshotStep{
		Path: "reference", ThresholdPercentage: 100, CaptureOut: "capture",
		Regions: &flow.Regions{Include: []flow.Box{{X: 5, Y: 0, Width: 5, Height: 5}}},
	})
	outcome = result.Data.(core.ScreenshotOutcome)
	if result.Success || outcome.TotalPixels != 25 || outcome.DifferingPixels != 1 || outcome.DiffPath == "" {
		t.Errorf("a kept difference should fail: %+v %s", outcome, result.Message)
	}
	if !strings.Contains(result.Message, "1 of 25 pixels differ") {
		t.Errorf("message = %q", result.Message)
	}
}

// U5: an element mask's pixels no longer count toward totalPixels.
func TestAssertScreenshotMaskCountsKeptPixels(t *testing.T) {
	dir := t.TempDir()
	writeReference(t, dir, tenByTen(t))
	fr := screenshotRunner(dir, tenByTen(t, image.Pt(1, 1)))
	result := fr.executeAssertScreenshot(&flow.AssertScreenshotStep{
		Path: "reference", ThresholdPercentage: 100, CaptureOut: "capture", Mask: []flow.Selector{{ID: "found"}},
	})
	if !result.Success {
		t.Fatalf("a masked difference should pass: %s", result.Message)
	}
	outcome := result.Data.(core.ScreenshotOutcome)
	if outcome.TotalPixels != 84 {
		t.Errorf("totalPixels = %d, want 100 less the 16 masked", outcome.TotalPixels)
	}
	if outcome.AppliedRegions == nil || !reflect.DeepEqual(outcome.AppliedRegions.Exclude, []flow.Box{{X: 0, Y: 0, Width: 4, Height: 4}}) {
		t.Errorf("appliedRegions = %+v", outcome.AppliedRegions)
	}
}

// U6/U11 and the early clip: every refusal answers USAGE, and a box outside
// the capture fails before a baseline is written from it.
func TestAssertScreenshotRegionsUsage(t *testing.T) {
	dir := t.TempDir()
	writeReference(t, dir, tenByTen(t))
	fr := screenshotRunner(dir, tenByTen(t))
	for name, step := range map[string]*flow.AssertScreenshotStep{
		"nothing kept": {
			Path: "reference", ThresholdPercentage: 100, Mask: []flow.Selector{{ID: "found"}},
			Regions: &flow.Regions{Include: []flow.Box{{X: 0, Y: 0, Width: 2, Height: 2}}},
		},
		"mask with cropOn": {
			Path: "reference", Mask: []flow.Selector{{ID: "found"}}, CropOn: &flow.Selector{ID: "found"},
		},
		"regions with cropOn": {
			Path: "reference", CropOn: &flow.Selector{ID: "found"},
			Regions: &flow.Regions{Exclude: []flow.Box{{X: 0, Y: 0, Width: 2, Height: 2}}},
		},
		"zero width": {
			Path:    "reference",
			Regions: &flow.Regions{Exclude: []flow.Box{{X: 0, Y: 0, Width: 0, Height: 2}}},
		},
		"wholly outside": {
			Path:    "reference",
			Regions: &flow.Regions{Exclude: []flow.Box{{X: 10, Y: 0, Width: 2, Height: 2}}},
		},
	} {
		result := fr.executeAssertScreenshot(step)
		if result.Success || outcomeCode(result.Error) != codeUsage {
			t.Errorf("%s: want a USAGE failure, got %+v", name, result)
		}
	}
	if result := fr.executeAssertScreenshot(&flow.AssertScreenshotStep{
		Path: "reference", ThresholdPercentage: 100, Mask: []flow.Selector{{ID: "found"}},
		Regions: &flow.Regions{Include: []flow.Box{{X: 0, Y: 0, Width: 2, Height: 2}}},
	}); !strings.Contains(result.Message, "regions and mask leave no pixel to compare") {
		t.Errorf("message = %q", result.Message)
	}

	result := fr.executeAssertScreenshot(&flow.AssertScreenshotStep{
		Path:    "missing",
		Regions: &flow.Regions{Exclude: []flow.Box{{X: 20, Y: 20, Width: 2, Height: 2}}},
	})
	if result.Success || !strings.Contains(result.Message, "outside the 10x10 image") {
		t.Errorf("a box outside the capture must fail: %+v", result)
	}
	if _, err := os.Stat(filepath.Join(dir, "missing.png")); !os.IsNotExist(err) {
		t.Errorf("no baseline may be written for a step that fails its regions: %v", err)
	}

	// Regions that keep no pixel fail before a baseline is written, with and
	// without --update-screenshots.
	nothingKept := &flow.Regions{
		Include: []flow.Box{{X: 0, Y: 0, Width: 5, Height: 5}},
		Exclude: []flow.Box{{X: 0, Y: 0, Width: 20, Height: 20}},
	}
	for _, update := range []bool{false, true} {
		fr.config.UpdateScreenshots = update
		for _, path := range []string{"missing", "reference"} {
			before, _ := os.ReadFile(filepath.Join(dir, path+".png"))
			result := fr.executeAssertScreenshot(&flow.AssertScreenshotStep{Path: path, Regions: nothingKept})
			if result.Success || outcomeCode(result.Error) != codeUsage || !strings.Contains(result.Message, "regions leave no pixel") {
				t.Errorf("update=%v %s: want a USAGE failure, got %+v", update, path, result)
			}
			after, _ := os.ReadFile(filepath.Join(dir, path+".png"))
			if !bytes.Equal(before, after) {
				t.Errorf("update=%v %s: the baseline must not be written", update, path)
			}
		}
	}
	fr.config.UpdateScreenshots = false
}

// U7: a masked comparison of two sizes fails SIZE_MISMATCH with no diff and
// clears a stale one.
func TestAssertScreenshotMaskedSizeMismatch(t *testing.T) {
	dir := t.TempDir()
	reference := writeReference(t, dir, tenByTen(t))
	diffPath := core.DiffScreenshotPath(reference)
	for _, step := range []*flow.AssertScreenshotStep{
		{Path: "reference", CaptureOut: "capture", Regions: &flow.Regions{Exclude: []flow.Box{{X: 0, Y: 0, Width: 2, Height: 2}}}},
		{Path: "reference", RequireBaseline: true, Mask: []flow.Selector{{ID: "found"}}},
		{Path: "reference", Mask: []flow.Selector{{ID: "found"}}},
	} {
		if err := os.WriteFile(diffPath, []byte("stale"), 0o644); err != nil {
			t.Fatal(err)
		}
		result := screenshotRunner(dir, sizedPNG(t, 10, 11)).executeAssertScreenshot(step)
		if result.Success {
			t.Fatal("a masked size mismatch must fail")
		}
		if !strings.Contains(result.Message, "expected 10x10, actual 10x11; regions and mask need images of one size") {
			t.Errorf("message = %q", result.Message)
		}
		if outcome, ok := result.Data.(core.ScreenshotOutcome); ok {
			if outcome.Code != core.SizeMismatchCode || outcome.DiffPath != "" || outcome.TotalPixels != 0 {
				t.Errorf("outcome = %+v", outcome)
			}
		} else if step.CaptureOut != "" || step.RequireBaseline {
			t.Errorf("data = %#v", result.Data)
		}
		if _, err := os.Stat(diffPath); !os.IsNotExist(err) {
			t.Errorf("the stale diff must be removed and none written: %v", err)
		}
	}
}

// U8: with regions and mask the stored images stay raw; no masked image is
// written anywhere but the diff.
func TestAssertScreenshotRegionsStoreRawImages(t *testing.T) {
	dir := t.TempDir()
	capture := tenByTen(t, image.Pt(1, 1), image.Pt(8, 8))
	masks := func(path string) *flow.AssertScreenshotStep {
		return &flow.AssertScreenshotStep{
			Path: path, ThresholdPercentage: 100, CaptureOut: path + "-capture",
			Regions: &flow.Regions{Exclude: []flow.Box{{X: 0, Y: 9, Width: 10, Height: 1}}},
			Mask:    []flow.Selector{{ID: "found"}},
		}
	}
	read := func(name string) []byte {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		return data
	}

	fr := screenshotRunner(dir, capture)
	created := fr.executeAssertScreenshot(masks("created"))
	if outcome := created.Data.(core.ScreenshotOutcome); outcome.Code != core.BaselineCreatedCode {
		t.Fatalf("created = %+v", created)
	}
	if !bytes.Equal(read("created.png"), capture) || !bytes.Equal(read("created-capture.png"), capture) {
		t.Error("BASELINE_CREATED and captureOut must be the raw capture")
	}

	reference := tenByTen(t)
	writeReference(t, dir, reference)
	failed := fr.executeAssertScreenshot(masks("reference"))
	if failed.Success {
		t.Fatal("the kept difference at (8,8) should fail")
	}
	if !bytes.Equal(read("reference.png"), reference) || !bytes.Equal(read("reference-capture.png"), capture) {
		t.Error("a comparison must leave the reference and the capture raw")
	}

	fr.config.UpdateScreenshots = true
	updated := fr.executeAssertScreenshot(masks("reference"))
	if outcome := updated.Data.(core.ScreenshotOutcome); outcome.Code != core.BaselineUpdatedCode {
		t.Fatalf("updated = %+v", updated)
	}
	if !bytes.Equal(read("reference.png"), capture) {
		t.Error("BASELINE_UPDATED must be the raw capture")
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	want := []string{"created-capture.png", "created.png", "reference-capture.png", "reference.png", "reference_diff.png"}
	if !reflect.DeepEqual(names, want) {
		t.Errorf("files = %v, want %v", names, want)
	}

}

// sizedPNG makes a white PNG of the given size.
func sizedPNG(t *testing.T, width, height int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(img, img.Bounds(), image.NewUniform(imagecolor.White), image.Point{}, draw.Src)
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}
