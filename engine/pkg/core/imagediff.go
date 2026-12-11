package core

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/jpeg" // register decoders
	"image/png"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

const maestroPixelTolerance = 0.1

// ImageDifference returns the fraction of pixels that differ between two
// encoded images (PNG or JPEG). Returns 1.0 when sizes differ or decoding
// fails — that's "maximally different", which lets callers stop comparing and
// retry rather than crashing on transient screenshot encoding hiccups.
//
// Used by waitForAnimationToEnd to detect a static screen: two consecutive
// screenshots with diff ≤ threshold (0.5% upstream) → animation complete.
//
// Cost is O(width × height). For a 1080×2340 Android screenshot that's ~2.5M
// pixels per comparison; in practice screenshots arrive every ~200ms so the
// polling rate is bounded by ADB round-trip, not pixel work.
func ImageDifference(a, b []byte) float64 {
	imgA, _, err := image.Decode(bytes.NewReader(a))
	if err != nil {
		return 1.0
	}
	imgB, _, err := image.Decode(bytes.NewReader(b))
	if err != nil {
		return 1.0
	}

	boundsA := imgA.Bounds()
	boundsB := imgB.Bounds()
	if boundsA != boundsB {
		return 1.0
	}

	total := boundsA.Dx() * boundsA.Dy()
	if total == 0 {
		return 1.0
	}

	differing := 0
	for y := boundsA.Min.Y; y < boundsA.Max.Y; y++ {
		for x := boundsA.Min.X; x < boundsA.Max.X; x++ {
			r1, g1, b1, _ := imgA.At(x, y).RGBA()
			r2, g2, b2, _ := imgB.At(x, y).RGBA()
			if r1 != r2 || g1 != g2 || b1 != b2 {
				differing++
			}
		}
	}
	return float64(differing) / float64(total)
}

// CheckImageDifference is a convenience wrapper that returns an explicit error
// for the same input as ImageDifference. Useful for callers that want to
// distinguish decoding failures from genuine pixel differences.
func CheckImageDifference(a, b []byte) (float64, error) {
	imgA, _, err := image.Decode(bytes.NewReader(a))
	if err != nil {
		return 1.0, fmt.Errorf("decode first image: %w", err)
	}
	imgB, _, err := image.Decode(bytes.NewReader(b))
	if err != nil {
		return 1.0, fmt.Errorf("decode second image: %w", err)
	}

	boundsA := imgA.Bounds()
	boundsB := imgB.Bounds()
	if boundsA != boundsB {
		return 1.0, nil
	}

	total := boundsA.Dx() * boundsA.Dy()
	if total == 0 {
		return 1.0, nil
	}

	differing := 0
	for y := boundsA.Min.Y; y < boundsA.Max.Y; y++ {
		for x := boundsA.Min.X; x < boundsA.Max.X; x++ {
			r1, g1, b1, _ := imgA.At(x, y).RGBA()
			r2, g2, b2, _ := imgB.At(x, y).RGBA()
			if r1 != r2 || g1 != g2 || b1 != b2 {
				differing++
			}
		}
	}
	return float64(differing) / float64(total), nil
}

// ImageMatchStats describes an assertScreenshot comparison: the match
// percentage plus the raw pixel counts behind it. The counts matter because a
// handful of differing pixels in a multi-megapixel screenshot rounds to
// "100.00%" at two decimals, which reads like a runner bug rather than a real
// (if tiny) visual difference (#138).
type ImageMatchStats struct {
	MatchPercentage float64
	DifferingPixels int
	TotalPixels     int
}

// CompareImages returns the percentage of pixels whose RGB color distance is
// within Maestro's per-pixel tolerance, along with the pixel counts. This
// mirrors Maestro's assertScreenshot comparison rather than requiring exact
// RGB equality.
//
// keep, when not nil, holds one entry per pixel, row-major: only kept pixels
// are counted, so TotalPixels is the kept count and a masked pixel never
// differs. A nil keep counts every pixel.
func CompareImages(expectedData, actualData []byte, keep []bool) (ImageMatchStats, error) {
	expected, _, err := image.Decode(bytes.NewReader(expectedData))
	if err != nil {
		return ImageMatchStats{}, fmt.Errorf("decode expected image: %w", err)
	}
	actual, _, err := image.Decode(bytes.NewReader(actualData))
	if err != nil {
		return ImageMatchStats{}, fmt.Errorf("decode actual image: %w", err)
	}

	expectedBounds := expected.Bounds()
	actualBounds := actual.Bounds()
	if expectedBounds.Dx() != actualBounds.Dx() || expectedBounds.Dy() != actualBounds.Dy() {
		return ImageMatchStats{}, fmt.Errorf(
			"screenshot size mismatch: expected %dx%d, actual %dx%d",
			expectedBounds.Dx(),
			expectedBounds.Dy(),
			actualBounds.Dx(),
			actualBounds.Dy(),
		)
	}

	total := expectedBounds.Dx() * expectedBounds.Dy()
	if err := checkKeepMask(keep, total); err != nil {
		return ImageMatchStats{}, err
	}
	if keep != nil {
		total = 0
		for _, k := range keep {
			if k {
				total++
			}
		}
	}
	if total == 0 {
		return ImageMatchStats{MatchPercentage: 100}, nil
	}

	differing := 0
	for i, differs := range differingPixelMask(
		expected, actual, expectedBounds, actualBounds, expectedBounds.Dx(), expectedBounds.Dy(),
	) {
		if differs && (keep == nil || keep[i]) {
			differing++
		}
	}
	return ImageMatchStats{
		MatchPercentage: 100 - float64(differing)/float64(total)*100,
		DifferingPixels: differing,
		TotalPixels:     total,
	}, nil
}

// CheckImageMatchPercentage returns just the match percentage of CompareImages.
func CheckImageMatchPercentage(expectedData, actualData []byte) (float64, error) {
	stats, err := CompareImages(expectedData, actualData, nil)
	if err != nil {
		return 0, err
	}
	return stats.MatchPercentage, nil
}

// MatchDecimals returns how many decimal places a match percentage needs so it
// does not print identically to the threshold it failed against. Two decimals
// turn 99.9998% into "100.00%", producing the nonsensical "100.00% match is
// below threshold 100.00%" (#138); widen precision until the two differ.
func MatchDecimals(match, threshold float64) int {
	const (
		minDecimals = 2
		maxDecimals = 6
	)
	for d := minDecimals; d < maxDecimals; d++ {
		if strconv.FormatFloat(match, 'f', d, 64) != strconv.FormatFloat(threshold, 'f', d, 64) {
			return d
		}
	}
	return maxDecimals
}

// DiffScreenshotPath returns the Maestro-style sidecar path for a screenshot
// comparison diff: "screen.png" → "screen_diff.png".
func DiffScreenshotPath(referencePath string) string {
	ext := filepath.Ext(referencePath)
	base := strings.TrimSuffix(referencePath, ext)
	if ext == "" {
		ext = ".png"
	}
	return base + "_diff" + ext
}

// Diff overlay knobs aligned with Maestro's ScreenshotMatch / ImageComparison defaults.
const (
	diffRectangleLineWidth = 4
	diffMinimalRectSize    = 40
	diffMergePad           = 16
)

type diffRect struct {
	minX, minY, maxX, maxY int
}

// WriteScreenshotDiff writes a PNG of the actual screenshot with transparent
// red rectangles around regions that differ from the expected image (beyond
// Maestro's per-pixel color tolerance). Mirrors Maestro's assertScreenshot
// _diff.png artifact style (rectangle overlay rather than per-pixel paint).
// keep, as for CompareImages, limits the rectangles to kept pixels; nil keeps
// every pixel.
func WriteScreenshotDiff(expectedData, actualData []byte, keep []bool, diffPath string) error {
	expected, _, err := image.Decode(bytes.NewReader(expectedData))
	if err != nil {
		return fmt.Errorf("decode expected image: %w", err)
	}
	actual, _, err := image.Decode(bytes.NewReader(actualData))
	if err != nil {
		return fmt.Errorf("decode actual image: %w", err)
	}

	expectedBounds := expected.Bounds()
	actualBounds := actual.Bounds()
	width, height := expectedBounds.Dx(), expectedBounds.Dy()
	if width != actualBounds.Dx() || height != actualBounds.Dy() {
		return fmt.Errorf(
			"screenshot size mismatch: expected %dx%d, actual %dx%d",
			width,
			height,
			actualBounds.Dx(),
			actualBounds.Dy(),
		)
	}

	if err := checkKeepMask(keep, width*height); err != nil {
		return err
	}
	mask := differingPixelMask(expected, actual, expectedBounds, actualBounds, width, height)
	if keep != nil {
		for i := range mask {
			mask[i] = mask[i] && keep[i]
		}
	}
	rects := mergeDiffRects(diffBoundingRects(mask, width, height), diffMergePad)
	for i := range rects {
		rects[i] = expandDiffRect(rects[i], width, height, diffMinimalRectSize)
	}

	diff := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(diff, diff.Bounds(), actual, actualBounds.Min, draw.Src)
	for _, r := range rects {
		drawDiffRectangle(diff, r, diffRectangleLineWidth)
	}

	if err := os.MkdirAll(filepath.Dir(diffPath), 0o755); err != nil {
		return fmt.Errorf("create diff directory: %w", err)
	}
	f, err := os.Create(diffPath)
	if err != nil {
		return fmt.Errorf("create diff file: %w", err)
	}
	defer func() { _ = f.Close() }() // safety net for early return; Close error surfaced below
	if err := png.Encode(f, diff); err != nil {
		return fmt.Errorf("encode diff PNG: %w", err)
	}
	// Surface a close error on the write path — a deferred, unchecked Close
	// can hide a final flush failure.
	if err := f.Close(); err != nil {
		return fmt.Errorf("close diff file: %w", err)
	}
	return nil
}

// checkKeepMask refuses a keep mask that does not hold one entry per pixel.
func checkKeepMask(keep []bool, pixels int) error {
	if keep != nil && len(keep) != pixels {
		return fmt.Errorf("keep mask has %d entries for %d pixels", len(keep), pixels)
	}
	return nil
}

func differingPixelMask(
	expected, actual image.Image,
	expectedBounds, actualBounds image.Rectangle,
	width, height int,
) []bool {
	maxColorDistance := math.Sqrt(255.0 * 255.0 * 3)
	differenceLimit := math.Pow(maestroPixelTolerance*maxColorDistance, 2)
	mask := make([]bool, width*height)
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			er, eg, eb, _ := expected.At(expectedBounds.Min.X+x, expectedBounds.Min.Y+y).RGBA()
			ar, ag, ab, _ := actual.At(actualBounds.Min.X+x, actualBounds.Min.Y+y).RGBA()
			dr := float64(int(ar>>8) - int(er>>8))
			dg := float64(int(ag>>8) - int(eg>>8))
			db := float64(int(ab>>8) - int(eb>>8))
			if dr*dr+dg*dg+db*db > differenceLimit {
				mask[y*width+x] = true
			}
		}
	}
	return mask
}

func diffBoundingRects(mask []bool, width, height int) []diffRect {
	visited := make([]bool, len(mask))
	var rects []diffRect
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			idx := y*width + x
			if !mask[idx] || visited[idx] {
				continue
			}
			r := floodDiffRect(mask, visited, width, height, x, y)
			rects = append(rects, r)
		}
	}
	return rects
}

func floodDiffRect(mask, visited []bool, width, height, startX, startY int) diffRect {
	type point struct{ x, y int }
	queue := []point{{startX, startY}}
	visited[startY*width+startX] = true
	r := diffRect{minX: startX, minY: startY, maxX: startX, maxY: startY}

	for len(queue) > 0 {
		p := queue[0]
		queue = queue[1:]
		if p.x < r.minX {
			r.minX = p.x
		}
		if p.y < r.minY {
			r.minY = p.y
		}
		if p.x > r.maxX {
			r.maxX = p.x
		}
		if p.y > r.maxY {
			r.maxY = p.y
		}
		for _, n := range []point{
			{p.x - 1, p.y}, {p.x + 1, p.y}, {p.x, p.y - 1}, {p.x, p.y + 1},
		} {
			if n.x < 0 || n.y < 0 || n.x >= width || n.y >= height {
				continue
			}
			idx := n.y*width + n.x
			if !mask[idx] || visited[idx] {
				continue
			}
			visited[idx] = true
			queue = append(queue, n)
		}
	}
	return r
}

func mergeDiffRects(rects []diffRect, pad int) []diffRect {
	if len(rects) == 0 {
		return nil
	}
	merged := append([]diffRect(nil), rects...)
	changed := true
	for changed {
		changed = false
		next := make([]diffRect, 0, len(merged))
		used := make([]bool, len(merged))
		for i := range merged {
			if used[i] {
				continue
			}
			cur := merged[i]
			for j := i + 1; j < len(merged); j++ {
				if used[j] {
					continue
				}
				if diffRectsOverlapOrNear(cur, merged[j], pad) {
					cur = unionDiffRect(cur, merged[j])
					used[j] = true
					changed = true
				}
			}
			used[i] = true
			next = append(next, cur)
		}
		merged = next
	}
	return merged
}

func diffRectsOverlapOrNear(a, b diffRect, pad int) bool {
	return !(a.maxX+pad < b.minX || b.maxX+pad < a.minX || a.maxY+pad < b.minY || b.maxY+pad < a.minY)
}

func unionDiffRect(a, b diffRect) diffRect {
	return diffRect{
		minX: min(a.minX, b.minX),
		minY: min(a.minY, b.minY),
		maxX: max(a.maxX, b.maxX),
		maxY: max(a.maxY, b.maxY),
	}
}

func expandDiffRect(r diffRect, width, height, minSize int) diffRect {
	w := r.maxX - r.minX + 1
	h := r.maxY - r.minY + 1
	if w < minSize {
		extra := minSize - w
		r.minX -= extra / 2
		r.maxX += extra - extra/2
	}
	if h < minSize {
		extra := minSize - h
		r.minY -= extra / 2
		r.maxY += extra - extra/2
	}
	if r.minX < 0 {
		r.minX = 0
	}
	if r.minY < 0 {
		r.minY = 0
	}
	if r.maxX >= width {
		r.maxX = width - 1
	}
	if r.maxY >= height {
		r.maxY = height - 1
	}
	return r
}

func drawDiffRectangle(img *image.RGBA, r diffRect, lineWidth int) {
	if lineWidth < 1 {
		lineWidth = 1
	}
	fill := color.RGBA{R: 255, A: 48} // translucent red wash
	border := color.RGBA{R: 255, A: 255}

	for y := r.minY; y <= r.maxY; y++ {
		for x := r.minX; x <= r.maxX; x++ {
			onBorder := x < r.minX+lineWidth || x > r.maxX-lineWidth ||
				y < r.minY+lineWidth || y > r.maxY-lineWidth
			if onBorder {
				img.SetRGBA(x, y, border)
				continue
			}
			under := img.RGBAAt(x, y)
			img.SetRGBA(x, y, blendRGBA(under, fill))
		}
	}
}

func blendRGBA(dst, src color.RGBA) color.RGBA {
	if src.A == 0 {
		return dst
	}
	if src.A == 255 {
		return src
	}
	inv := 255 - uint16(src.A)
	return color.RGBA{
		R: uint8((uint16(src.R)*uint16(src.A) + uint16(dst.R)*inv) / 255),
		G: uint8((uint16(src.G)*uint16(src.A) + uint16(dst.G)*inv) / 255),
		B: uint8((uint16(src.B)*uint16(src.A) + uint16(dst.B)*inv) / 255),
		A: 255,
	}
}

// MaskRegions masks an image for a comparison. With no include box every
// pixel is kept, otherwise only those inside the union of the include boxes;
// then every exclude box, and after them each element's bounds, are dropped
// from the kept set, whatever the order of the lists. Regions are in the
// image's own pixels; element bounds are in screen points and are scaled to
// the image as screenW×screenH, which only element bounds need.
//
// It returns the image as a PNG with every masked pixel painted opaque black,
// the keep mask (one entry per pixel, row-major) for CompareImages and
// WriteScreenshotDiff, and the boxes it applied, clipped to the image: the
// include boxes (none when the whole image is kept), then the exclude boxes
// followed by the scaled element boxes. A box wholly outside the image, or
// masks that keep no pixel, are a *UsageError. An element whose scaled box
// lies wholly outside the image is skipped.
func MaskRegions(
	data []byte,
	regions flow.Regions,
	elementBounds []Bounds,
	screenW, screenH int,
) ([]byte, []bool, flow.Regions, error) {
	if len(elementBounds) > 0 && (screenW <= 0 || screenH <= 0) {
		return nil, nil, flow.Regions{}, fmt.Errorf("mask requires screen dimensions")
	}
	decoded, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, nil, flow.Regions{}, fmt.Errorf("decode image to mask: %w", err)
	}
	b := decoded.Bounds()
	width, height := b.Dx(), b.Dy()
	applied, err := ClipRegions(regions, image.Pt(width, height))
	if err != nil {
		return nil, nil, flow.Regions{}, err
	}
	imageRect := image.Rect(0, 0, width, height)
	for _, m := range elementBounds {
		rect := scaleElementBounds(m, width, height, screenW, screenH).Intersect(imageRect)
		if rect.Empty() {
			continue
		}
		applied.Exclude = append(applied.Exclude, boxOf(rect))
	}

	keep := keepSet(applied, width, height)

	out := image.NewRGBA(imageRect)
	draw.Draw(out, out.Bounds(), decoded, b.Min, draw.Src)
	kept := 0
	black := color.RGBA{A: 255}
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			if keep[y*width+x] {
				kept++
				continue
			}
			out.SetRGBA(x, y, black)
		}
	}
	if kept == 0 {
		return nil, nil, flow.Regions{}, &UsageError{Msg: "regions and mask leave no pixel to compare"}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, out); err != nil {
		return nil, nil, flow.Regions{}, fmt.Errorf("encode masked image: %w", err)
	}
	return buf.Bytes(), keep, applied, nil
}

// keepSet marks the pixels of a width x height image that clipped regions
// keep: inside an include box (every pixel when there is none) and outside
// every exclude box.
func keepSet(applied flow.Regions, width, height int) []bool {
	keep := make([]bool, width*height)
	if len(applied.Include) == 0 {
		for i := range keep {
			keep[i] = true
		}
	}
	setBox := func(box flow.Box, value bool) {
		for y := box.Y; y < box.Y+box.Height; y++ {
			row := keep[y*width : (y+1)*width]
			for x := box.X; x < box.X+box.Width; x++ {
				row[x] = value
			}
		}
	}
	for _, box := range applied.Include {
		setBox(box, true)
	}
	for _, box := range applied.Exclude {
		setBox(box, false)
	}
	return keep
}

// keepsAnyPixel reports whether clipped regions keep any pixel of an image
// of the given size, from the boxes alone: the boxes' edges cut the image
// into cells that each box covers wholly or not at all, so one pixel per
// cell answers for the cell.
func keepsAnyPixel(applied flow.Regions, size image.Point) bool {
	xs, ys := []int{0, size.X}, []int{0, size.Y}
	for _, boxes := range [][]flow.Box{applied.Include, applied.Exclude} {
		for _, box := range boxes {
			xs = append(xs, box.X, box.X+box.Width)
			ys = append(ys, box.Y, box.Y+box.Height)
		}
	}
	slices.Sort(xs)
	slices.Sort(ys)
	xs, ys = slices.Compact(xs), slices.Compact(ys)
	in := func(boxes []flow.Box, p image.Point) bool {
		for _, box := range boxes {
			if p.In(image.Rect(box.X, box.Y, box.X+box.Width, box.Y+box.Height)) {
				return true
			}
		}
		return false
	}
	for _, x := range xs[:len(xs)-1] {
		for _, y := range ys[:len(ys)-1] {
			p := image.Pt(x, y)
			if (len(applied.Include) == 0 || in(applied.Include, p)) && !in(applied.Exclude, p) {
				return true
			}
		}
	}
	return false
}

// ClipRegions clips each box to an image of the given size. A box that clips
// to nothing, wholly outside the image, or whose far edge overflows an int,
// is a *UsageError naming it and the image size, and so are boxes that
// together keep no pixel. The result's lists are never nil, so JSON shows []
// for an empty one.
func ClipRegions(regions flow.Regions, size image.Point) (flow.Regions, error) {
	imageRect := image.Rect(0, 0, size.X, size.Y)
	clip := func(name string, boxes []flow.Box) ([]flow.Box, error) {
		clipped := make([]flow.Box, 0, len(boxes))
		for i, box := range boxes {
			if box.Width > 0 && box.Height > 0 && (box.X > math.MaxInt-box.Width || box.Y > math.MaxInt-box.Height) {
				return nil, &UsageError{Msg: fmt.Sprintf(
					"assertScreenshot: regions.%s[%d] {x: %d, y: %d, width: %d, height: %d} reaches past the largest coordinate",
					name, i, box.X, box.Y, box.Width, box.Height,
				)}
			}
			rect := image.Rect(box.X, box.Y, box.X+box.Width, box.Y+box.Height).Intersect(imageRect)
			if box.Width <= 0 || box.Height <= 0 || rect.Empty() {
				return nil, &UsageError{Msg: fmt.Sprintf(
					"assertScreenshot: regions.%s[%d] {x: %d, y: %d, width: %d, height: %d} is outside the %dx%d image",
					name, i, box.X, box.Y, box.Width, box.Height, size.X, size.Y,
				)}
			}
			clipped = append(clipped, boxOf(rect))
		}
		return clipped, nil
	}
	include, err := clip("include", regions.Include)
	if err != nil {
		return flow.Regions{}, err
	}
	exclude, err := clip("exclude", regions.Exclude)
	if err != nil {
		return flow.Regions{}, err
	}
	clipped := flow.Regions{Include: include, Exclude: exclude}
	if !keepsAnyPixel(clipped, size) {
		return flow.Regions{}, &UsageError{Msg: fmt.Sprintf(
			"assertScreenshot: regions leave no pixel of the %dx%d image to compare", size.X, size.Y,
		)}
	}
	return clipped, nil
}

// scaleElementBounds scales screen-space bounds to an image's pixels: the
// origin rounded down and the far edge up, so the box covers the element.
func scaleElementBounds(m Bounds, width, height, screenW, screenH int) image.Rectangle {
	// A driver caches its screen size at setup, in the orientation it had then.
	// An image whose shape is that size turned on its side was captured after a
	// rotation, so the bounds are in the rotated screen's points.
	if (width > height) != (screenW > screenH) && width != height && screenW != screenH {
		screenW, screenH = screenH, screenW
	}
	scaleX := float64(width) / float64(screenW)
	scaleY := float64(height) / float64(screenH)
	return image.Rect(
		int(math.Floor(float64(m.X)*scaleX)),
		int(math.Floor(float64(m.Y)*scaleY)),
		int(math.Ceil(float64(m.X+m.Width)*scaleX)),
		int(math.Ceil(float64(m.Y+m.Height)*scaleY)),
	)
}

func boxOf(r image.Rectangle) flow.Box {
	return flow.Box{X: r.Min.X, Y: r.Min.Y, Width: r.Dx(), Height: r.Dy()}
}

// PadToCommonSize makes two images the same size by extending each with opaque
// magenta on the right and bottom, so a screen that grew can be compared and
// its diff shows where. Same-sized images come back untouched.
func PadToCommonSize(aData, bData []byte) ([]byte, []byte, error) {
	a, _, err := image.Decode(bytes.NewReader(aData))
	if err != nil {
		return nil, nil, fmt.Errorf("decode expected image: %w", err)
	}
	b, _, err := image.Decode(bytes.NewReader(bData))
	if err != nil {
		return nil, nil, fmt.Errorf("decode actual image: %w", err)
	}
	if a.Bounds().Size() == b.Bounds().Size() {
		return aData, bData, nil
	}
	width := max(a.Bounds().Dx(), b.Bounds().Dx())
	height := max(a.Bounds().Dy(), b.Bounds().Dy())
	pad := func(img image.Image) ([]byte, error) {
		canvas := image.NewRGBA(image.Rect(0, 0, width, height))
		draw.Draw(canvas, canvas.Bounds(), image.NewUniform(color.RGBA{R: 255, B: 255, A: 255}), image.Point{}, draw.Src)
		draw.Draw(canvas, image.Rect(0, 0, img.Bounds().Dx(), img.Bounds().Dy()), img, img.Bounds().Min, draw.Src)
		var out bytes.Buffer
		if err := png.Encode(&out, canvas); err != nil {
			return nil, err
		}
		return out.Bytes(), nil
	}
	paddedA, err := pad(a)
	if err != nil {
		return nil, nil, err
	}
	paddedB, err := pad(b)
	if err != nil {
		return nil, nil, err
	}
	return paddedA, paddedB, nil
}

// ScreenshotOutcome is assertScreenshot's result data when a caller opted into
// requireBaseline or captureOut, so it need not parse a message.
type ScreenshotOutcome struct {
	Code            string  `json:"code,omitempty"`
	MatchPercentage float64 `json:"matchPercentage"`
	DifferingPixels int     `json:"differingPixels"`
	TotalPixels     int     `json:"totalPixels"`
	DiffPath        string  `json:"diffPath,omitempty"`
	CapturePath     string  `json:"capturePath,omitempty"`
	// AppliedRegions are the boxes a masked comparison applied, clipped to the
	// image: the include boxes, then the exclude boxes followed by the element
	// mask boxes, all in image pixels. Unset when nothing was masked.
	AppliedRegions *flow.Regions `json:"appliedRegions,omitempty"`
}

// BaselineMissingCode names a comparison that had no reference to compare with.
const BaselineMissingCode = "BASELINE_MISSING"

// SizeMismatchCode names a comparison whose reference and capture differ in
// size. It always fails: the padded match percentage only describes the diff.
const SizeMismatchCode = "SIZE_MISMATCH"

// BaselineCreatedCode names a passing step that compared nothing: it wrote its
// capture as the missing reference.
const BaselineCreatedCode = "BASELINE_CREATED"

// BaselineUpdatedCode names a passing step that compared nothing: it rewrote
// its reference from its capture under --update-screenshots.
const BaselineUpdatedCode = "BASELINE_UPDATED"

// ImageSize reads an encoded image's width and height from its header.
func ImageSize(data []byte) (image.Point, error) {
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return image.Point{}, fmt.Errorf("decode image size: %w", err)
	}
	return image.Pt(config.Width, config.Height), nil
}
