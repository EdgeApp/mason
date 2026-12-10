package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// regionsPNG makes a white image with the listed pixels painted c.
func regionsPNG(t *testing.T, w, h int, c color.Color, points ...image.Point) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.White)
		}
	}
	for _, p := range points {
		img.Set(p.X, p.Y, c)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// keptSet lists the kept pixels of a w-wide keep mask as points.
func keptSet(keep []bool, w int) map[image.Point]bool {
	kept := map[image.Point]bool{}
	for i, k := range keep {
		if k {
			kept[image.Pt(i%w, i/w)] = true
		}
	}
	return kept
}

func isBlack(t *testing.T, data []byte, x, y int) bool {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	r, g, b, a := img.At(x, y).RGBA()
	return r == 0 && g == 0 && b == 0 && a == 0xffff
}

// U1: no include keeps every pixel; two includes keep their union; excludes
// mask after the includes, whatever the list order.
func TestMaskRegions_IncludeAndExclude(t *testing.T) {
	src := regionsPNG(t, 10, 10, color.White)

	_, keep, applied, err := MaskRegions(src, flow.Regions{}, nil, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(keptSet(keep, 10)) != 100 {
		t.Errorf("no regions should keep every pixel, kept %d", len(keptSet(keep, 10)))
	}
	if applied.Include == nil || applied.Exclude == nil || len(applied.Include)+len(applied.Exclude) != 0 {
		t.Errorf("applied = %#v, want empty non-nil lists", applied)
	}

	exclude := flow.Regions{Exclude: []flow.Box{{X: 0, Y: 0, Width: 10, Height: 2}}}
	masked, keep, _, err := MaskRegions(src, exclude, nil, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if n := len(keptSet(keep, 10)); n != 80 {
		t.Errorf("an exclude-only mask should keep 80 pixels, kept %d", n)
	}
	if !isBlack(t, masked, 5, 1) || isBlack(t, masked, 5, 2) {
		t.Error("the excluded rows should be black and the rest untouched")
	}

	union := flow.Regions{Include: []flow.Box{
		{X: 0, Y: 0, Width: 2, Height: 2},
		{X: 1, Y: 1, Width: 2, Height: 2}, // overlaps the first at (1,1)
	}}
	_, keep, _, err = MaskRegions(src, union, nil, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := map[image.Point]bool{
		{0, 0}: true, {1, 0}: true, {0, 1}: true, {1, 1}: true,
		{2, 1}: true, {1, 2}: true, {2, 2}: true,
	}
	if got := keptSet(keep, 10); !reflect.DeepEqual(got, want) {
		t.Errorf("kept = %v, want the union %v", got, want)
	}

	// An exclude listed before or after an overlapping include still masks.
	for _, regions := range []flow.Regions{
		{Exclude: []flow.Box{{X: 0, Y: 0, Width: 1, Height: 1}}, Include: []flow.Box{{X: 0, Y: 0, Width: 3, Height: 3}}},
		{Include: []flow.Box{{X: 0, Y: 0, Width: 3, Height: 3}}, Exclude: []flow.Box{{X: 0, Y: 0, Width: 1, Height: 1}}},
	} {
		_, keep, _, err := MaskRegions(src, regions, nil, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		got := keptSet(keep, 10)
		if got[image.Pt(0, 0)] || len(got) != 8 {
			t.Errorf("exclude inside an include must mask: kept %v", got)
		}
	}
}

// U2: a box reaching past the image is clipped; one wholly outside is refused,
// naming it and the image size; a non-positive box is refused too.
func TestClipRegions(t *testing.T) {
	size := image.Pt(10, 20)
	clipped, err := ClipRegions(flow.Regions{
		Include: []flow.Box{{X: -5, Y: 15, Width: 8, Height: 10}},
		Exclude: []flow.Box{{X: 8, Y: 0, Width: 50, Height: 1}},
	}, size)
	if err != nil {
		t.Fatal(err)
	}
	want := flow.Regions{
		Include: []flow.Box{{X: 0, Y: 15, Width: 3, Height: 5}},
		Exclude: []flow.Box{{X: 8, Y: 0, Width: 2, Height: 1}},
	}
	if !reflect.DeepEqual(clipped, want) {
		t.Errorf("clipped = %+v, want %+v", clipped, want)
	}

	for _, regions := range []flow.Regions{
		{Exclude: []flow.Box{{X: 0, Y: 0, Width: 1, Height: 1}, {X: 10, Y: 0, Width: 5, Height: 5}}},
		{Include: []flow.Box{{X: 0, Y: 0, Width: 0, Height: 5}}},
		{Include: []flow.Box{{X: -9, Y: -9, Width: 4, Height: 4}}},
	} {
		_, err := ClipRegions(regions, size)
		var usage *UsageError
		if !errors.As(err, &usage) || !strings.Contains(err.Error(), "10x20") {
			t.Errorf("%+v: err = %v, want a usage error naming the 10x20 image", regions, err)
		}
	}
	_, err = ClipRegions(flow.Regions{Exclude: []flow.Box{{X: 0, Y: 0, Width: 1, Height: 1}, {X: 10, Y: 0, Width: 5, Height: 5}}}, size)
	if err == nil || !strings.Contains(err.Error(), "regions.exclude[1]") {
		t.Errorf("err = %v, want the box named", err)
	}

	// Boxes that together keep no pixel are refused here, before any baseline.
	_, err = ClipRegions(flow.Regions{
		Include: []flow.Box{{X: 0, Y: 0, Width: 5, Height: 5}},
		Exclude: []flow.Box{{X: 0, Y: 0, Width: 20, Height: 20}},
	}, size)
	var usage *UsageError
	if !errors.As(err, &usage) || !strings.Contains(err.Error(), "regions leave no pixel of the 10x20 image") {
		t.Errorf("err = %v, want a usage error for regions keeping no pixel", err)
	}
	// A far edge that overflows an int is refused, not wrapped round to a
	// box covering the image.
	for _, box := range []flow.Box{
		{X: math.MaxInt - 500, Y: 0, Width: 1000, Height: 5},
		{X: 0, Y: math.MaxInt - 500, Width: 5, Height: 1000},
	} {
		_, err := ClipRegions(flow.Regions{Exclude: []flow.Box{box}}, size)
		if !errors.As(err, &usage) || !strings.Contains(err.Error(), "reaches past the largest coordinate") {
			t.Errorf("%+v: err = %v, want an overflow usage error", box, err)
		}
	}

	src := regionsPNG(t, 10, 20, color.White)
	if _, _, _, err := MaskRegions(src, flow.Regions{Include: []flow.Box{{X: 50, Y: 50, Width: 1, Height: 1}}}, nil, 0, 0); err == nil {
		t.Error("MaskRegions must refuse a box wholly outside the image")
	}
	_, _, applied, err := MaskRegions(src, flow.Regions{Exclude: []flow.Box{{X: 5, Y: 18, Width: 10, Height: 10}}}, nil, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if want := []flow.Box{{X: 5, Y: 18, Width: 5, Height: 2}}; !reflect.DeepEqual(applied.Exclude, want) {
		t.Errorf("applied.Exclude = %+v, want the clipped %+v", applied.Exclude, want)
	}
}

// U3: element bounds are scaled from screen points and applied as excludes
// after the caller's; one scaled wholly off the image is skipped.
func TestMaskRegions_ElementBounds(t *testing.T) {
	src := regionsPNG(t, 20, 20, color.White)
	regions := flow.Regions{Exclude: []flow.Box{{X: 0, Y: 19, Width: 20, Height: 1}}}
	bounds := []Bounds{{X: 1, Y: 1, Width: 2, Height: 2}, {X: 40, Y: 40, Width: 2, Height: 2}}
	masked, keep, applied, err := MaskRegions(src, regions, bounds, 10, 10)
	if err != nil {
		t.Fatal(err)
	}
	want := []flow.Box{{X: 0, Y: 19, Width: 20, Height: 1}, {X: 2, Y: 2, Width: 4, Height: 4}}
	if !reflect.DeepEqual(applied.Exclude, want) {
		t.Errorf("applied.Exclude = %+v, want the caller's box then the element's %+v", applied.Exclude, want)
	}
	if keep[3*20+3] || !keep[1*20+1] {
		t.Error("the element's scaled box should be masked and the rest kept")
	}
	if !isBlack(t, masked, 5, 5) || isBlack(t, masked, 6, 6) {
		t.Error("the element's scaled box should be painted black")
	}
	if n := len(keptSet(keep, 20)); n != 400-20-16 {
		t.Errorf("kept %d pixels, want %d", n, 400-20-16)
	}
}

// U6: masks that keep no pixel are a usage error.
func TestMaskRegions_NothingKept(t *testing.T) {
	src := regionsPNG(t, 10, 10, color.White)
	_, _, _, err := MaskRegions(src, flow.Regions{
		Include: []flow.Box{{X: 0, Y: 0, Width: 5, Height: 10}},
	}, []Bounds{{X: 0, Y: 0, Width: 5, Height: 10}}, 10, 10)
	var usage *UsageError
	if !errors.As(err, &usage) || err.Error() != "regions and mask leave no pixel to compare" {
		t.Errorf("err = %v", err)
	}
}

// U4: the keep mask, not the colour, decides: a kept pixel the app drew black
// that differs counts; a masked pixel that differs never does.
func TestCompareImages_KeepMask(t *testing.T) {
	// Pixel (1,1) is black on the reference and red on the capture; pixel
	// (8,8) differs too.
	reference := regionsPNG(t, 10, 10, color.Black, image.Pt(1, 1))
	capture := regionsPNG(t, 10, 10, color.RGBA{R: 255, A: 255}, image.Pt(1, 1), image.Pt(8, 8))

	regions := flow.Regions{Exclude: []flow.Box{{X: 5, Y: 5, Width: 5, Height: 5}}}
	maskedRef, keep, _, err := MaskRegions(reference, regions, nil, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	maskedCap, _, _, err := MaskRegions(capture, regions, nil, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	stats, err := CompareImages(maskedRef, maskedCap, keep)
	if err != nil {
		t.Fatal(err)
	}
	if stats.TotalPixels != 75 || stats.DifferingPixels != 1 {
		t.Errorf("stats = %+v, want the black kept pixel differing out of 75", stats)
	}
	if want := 100 - 100.0/75; stats.MatchPercentage != want {
		t.Errorf("match = %v, want %v over the kept pixels", stats.MatchPercentage, want)
	}

	// The unmasked images: both pixels differ, out of 100.
	stats, err = CompareImages(reference, capture, nil)
	if err != nil || stats.TotalPixels != 100 || stats.DifferingPixels != 2 {
		t.Errorf("unmasked stats = %+v, %v", stats, err)
	}

	// A keep mask that masks the differing pixels counts no difference even on
	// the raw images.
	all := make([]bool, 100)
	for i := range all {
		all[i] = true
	}
	all[11], all[88] = false, false
	stats, err = CompareImages(reference, capture, all)
	if err != nil || stats.DifferingPixels != 0 || stats.TotalPixels != 98 {
		t.Errorf("masked raw stats = %+v, %v", stats, err)
	}

	if _, err := CompareImages(reference, capture, make([]bool, 3)); err == nil {
		t.Error("a keep mask of the wrong length must fail")
	}
	stats, err = CompareImages(reference, capture, make([]bool, 100))
	if err != nil || stats.MatchPercentage != 100 || stats.TotalPixels != 0 {
		t.Errorf("an all-masked comparison = %+v, %v", stats, err)
	}
}

// U9: the diff draws rectangles only around kept differences and leaves
// masked areas black; a keep mask of the wrong length fails.
func TestWriteScreenshotDiff_KeepMask(t *testing.T) {
	reference := regionsPNG(t, 80, 80, color.White)
	var points []image.Point
	for y := 0; y < 10; y++ {
		for x := 0; x < 10; x++ {
			points = append(points, image.Pt(x, y), image.Pt(60+x, 60+y))
		}
	}
	capture := regionsPNG(t, 80, 80, color.RGBA{B: 255, A: 255}, points...)

	regions := flow.Regions{Exclude: []flow.Box{{X: 0, Y: 0, Width: 30, Height: 30}}}
	maskedRef, keep, _, err := MaskRegions(reference, regions, nil, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	maskedCap, _, _, err := MaskRegions(capture, regions, nil, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	diffPath := filepath.Join(t.TempDir(), "screen_diff.png")
	if err := WriteScreenshotDiff(maskedRef, maskedCap, keep, diffPath); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(diffPath)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	red := func(x, y int) bool {
		r, g, b, _ := img.At(x, y).RGBA()
		return r>>8 == 255 && g == 0 && b == 0
	}
	for y := 0; y < 30; y++ {
		for x := 0; x < 30; x++ {
			if r, g, b, _ := img.At(x, y).RGBA(); r != 0 || g != 0 || b != 0 {
				t.Fatalf("masked pixel (%d,%d) is not black: no rectangle may sit there", x, y)
			}
		}
	}
	found := false
	for y := 50; y < 80 && !found; y++ {
		for x := 50; x < 80; x++ {
			if red(x, y) {
				found = true
				break
			}
		}
	}
	if !found {
		t.Error("the kept difference should have a red rectangle")
	}
	if err := WriteScreenshotDiff(maskedRef, maskedCap, make([]bool, 5), diffPath); err == nil {
		t.Error("a keep mask of the wrong length must fail")
	}
}

// U10: the applied regions marshal with both lists, as JSON arrays.
func TestScreenshotOutcome_AppliedRegionsJSON(t *testing.T) {
	src := regionsPNG(t, 10, 10, color.White)
	_, _, applied, err := MaskRegions(src, flow.Regions{
		Include: []flow.Box{{X: 0, Y: 0, Width: 20, Height: 5}},
	}, []Bounds{{X: 0, Y: 0, Width: 1, Height: 1}}, 10, 10)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(ScreenshotOutcome{AppliedRegions: &applied})
	if err != nil {
		t.Fatal(err)
	}
	want := `"appliedRegions":{"include":[{"x":0,"y":0,"width":10,"height":5}],"exclude":[{"x":0,"y":0,"width":1,"height":1}]}`
	if !strings.Contains(string(data), want) {
		t.Errorf("json = %s, want %s", data, want)
	}
	data, _ = json.Marshal(ScreenshotOutcome{})
	if strings.Contains(string(data), "appliedRegions") {
		t.Errorf("an unmasked outcome must omit appliedRegions: %s", data)
	}
}

// keepsAnyPixel decides from the boxes alone what a per-pixel keep set
// would: here against keepSet for many random clipped boxes, including the
// cases where excludes tile every include exactly.
func TestKeepsAnyPixelMatchesKeepSet(t *testing.T) {
	size := image.Pt(12, 9)
	rng := rand.New(rand.NewPCG(1, 2))
	randomBoxes := func(n int) []flow.Box {
		boxes := make([]flow.Box, n)
		for i := range boxes {
			x, y := rng.IntN(size.X), rng.IntN(size.Y)
			boxes[i] = flow.Box{X: x, Y: y, Width: 1 + rng.IntN(size.X-x), Height: 1 + rng.IntN(size.Y-y)}
		}
		return boxes
	}
	cases := []flow.Regions{
		{},
		{Exclude: []flow.Box{{X: 0, Y: 0, Width: 12, Height: 9}}},
		{Exclude: []flow.Box{{X: 0, Y: 0, Width: 6, Height: 9}, {X: 6, Y: 0, Width: 6, Height: 9}}},
		{Include: []flow.Box{{X: 2, Y: 2, Width: 4, Height: 4}}, Exclude: []flow.Box{{X: 2, Y: 2, Width: 2, Height: 4}, {X: 4, Y: 2, Width: 2, Height: 4}}},
		{Include: []flow.Box{{X: 2, Y: 2, Width: 4, Height: 4}}, Exclude: []flow.Box{{X: 2, Y: 2, Width: 2, Height: 4}, {X: 4, Y: 2, Width: 2, Height: 3}}},
	}
	for i := 0; i < 2000; i++ {
		cases = append(cases, flow.Regions{Include: randomBoxes(rng.IntN(3)), Exclude: randomBoxes(rng.IntN(6))})
	}
	for _, regions := range cases {
		want := slices.Contains(keepSet(regions, size.X, size.Y), true)
		if got := keepsAnyPixel(regions, size); got != want {
			t.Fatalf("%+v: keepsAnyPixel = %v, keepSet keeps a pixel = %v", regions, got, want)
		}
	}
}
