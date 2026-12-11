package flow

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// U2/U11: parse-time validation refuses a box with no area, a list over the
// box cap and regions with cropOn, naming the box or list; a flow with valid regions parses them.
func TestParse_AssertScreenshotRegions(t *testing.T) {
	parsed, err := Parse([]byte(`
- assertScreenshot:
    path: home.png
    regions:
      include:
        - {x: 0, y: 100, width: 1080, height: 2000}
      exclude:
        - {x: 0, y: 0, width: 1080, height: 90}
`), "test.yaml")
	if err != nil {
		t.Fatal(err)
	}
	step := parsed.Steps[0].(*AssertScreenshotStep)
	want := &Regions{
		Include: []Box{{X: 0, Y: 100, Width: 1080, Height: 2000}},
		Exclude: []Box{{X: 0, Y: 0, Width: 1080, Height: 90}},
	}
	if !reflect.DeepEqual(step.Regions, want) {
		t.Errorf("Regions = %+v, want %+v", step.Regions, want)
	}

	for _, c := range []struct{ yaml, want string }{
		{`
- assertScreenshot:
    path: a.png
    regions:
      exclude:
        - {x: 0, y: 0, width: 10, height: 10}
        - {x: 0, y: 0, width: 0, height: 40}
`, "regions.exclude[1]: width and height must be positive, got 0x40"},
		{`
- assertScreenshot:
    path: a.png
    regions:
      include:
        - {x: 0, y: 0, width: 10, height: -1}
`, "regions.include[0]: width and height must be positive, got 10x-1"},
		{`
- assertScreenshot:
    path: a.png
    cropOn: {id: banner}
    regions:
      exclude:
        - {x: 0, y: 0, width: 10, height: 10}
`, "assertScreenshot cannot combine regions with cropOn"},
	} {
		if _, err := Parse([]byte(c.yaml), "test.yaml"); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("err = %v, want %q", err, c.want)
		}
		if _, err := ParseStep([]byte(strings.TrimPrefix(strings.TrimSpace(c.yaml), "- ")), "cli"); err == nil {
			t.Errorf("ParseStep must refuse it too: %s", c.yaml)
		}
	}

	// Each list takes at most MaxRegionBoxes boxes: 64 parse, 65 do not.
	boxes := func(n int) string {
		var b strings.Builder
		for i := 0; i < n; i++ {
			fmt.Fprintf(&b, "        - {x: %d, y: 0, width: 1, height: 1}\n", i)
		}
		return b.String()
	}
	for _, list := range []string{"include", "exclude"} {
		if _, err := Parse([]byte("- assertScreenshot:\n    path: a.png\n    regions:\n      "+list+":\n"+boxes(MaxRegionBoxes)), "test.yaml"); err != nil {
			t.Errorf("%d %s boxes: %v", MaxRegionBoxes, list, err)
		}
		want := fmt.Sprintf("regions.%s has %d boxes, at most %d allowed", list, MaxRegionBoxes+1, MaxRegionBoxes)
		if _, err := Parse([]byte("- assertScreenshot:\n    path: a.png\n    regions:\n      "+list+":\n"+boxes(MaxRegionBoxes+1)), "test.yaml"); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("err = %v, want %q", err, want)
		}
	}

	// Empty regions mask nothing, so they combine with cropOn.
	if _, err := Parse([]byte("- assertScreenshot: {path: a.png, cropOn: {id: x}, regions: {}}"), "test.yaml"); err != nil {
		t.Errorf("empty regions with cropOn: %v", err)
	}
}

// U12: the JSON a REST or CLI caller sends builds the same step as YAML.
func TestBuildStep_AssertScreenshotRegionsFromJSON(t *testing.T) {
	var value any
	if err := json.Unmarshal([]byte(`{"path":"home.png","regions":{"include":[{"x":0,"y":100,"width":1080,"height":2000}],"exclude":[{"x":0,"y":0,"width":1080,"height":90}]}}`), &value); err != nil {
		t.Fatal(err)
	}
	built, err := BuildStep("assertScreenshot", value, "rest")
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := Parse([]byte(`
- assertScreenshot:
    path: home.png
    regions:
      include: [{x: 0, y: 100, width: 1080, height: 2000}]
      exclude: [{x: 0, y: 0, width: 1080, height: 90}]
`), "rest")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(built, parsed.Steps[0]) {
		t.Errorf("built %+v, parsed %+v", built, parsed.Steps[0])
	}

	if err := json.Unmarshal([]byte(`{"path":"a.png","regions":{"exclude":[{"x":0,"y":0,"width":0,"height":5}]}}`), &value); err != nil {
		t.Fatal(err)
	}
	if _, err := BuildStep("assertScreenshot", value, "rest"); err == nil {
		t.Error("a zero-width box must not build")
	}
}

func TestRegionsHasBoxes(t *testing.T) {
	var none *Regions
	if none.HasBoxes() || (&Regions{}).HasBoxes() {
		t.Error("nil or empty regions have no boxes")
	}
	if !(&Regions{Exclude: []Box{{Width: 1, Height: 1}}}).HasBoxes() {
		t.Error("an exclude box counts")
	}
}
