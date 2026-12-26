package flow

// maestro-d addition. This file is not part of upstream maestro-runner.
// setViewport: the size of a browser session's pages.

import (
	"errors"
	"fmt"
	"reflect"
	"strconv"

	"gopkg.in/yaml.v3"
)

// The limits of setViewport's fields.
const (
	MaxViewportSide      = 10000
	MaxDeviceScaleFactor = 5
)

// SetViewportStep resizes the browser's pages: the current tab at once, every tab openTab makes after it, and the tabs the session already sized when they are next used, across navigations, until the next setViewport or setOrientation or the end of the session. A tab or window the page opens itself (a target=_blank link) keeps its own size until setViewport or setOrientation runs on it. Each call states the whole viewport: deviceScaleFactor and mobile go back to their defaults when left out. Points, screenshots, and recordings and streams started after it have the new size. Browser only: any other device answers UNSUPPORTED.
type SetViewportStep struct {
	BaseStep          `yaml:",inline"`
	Width             int     `yaml:"width"`             // CSS pixels, 1 to 10000
	Height            int     `yaml:"height"`            // CSS pixels, 1 to 10000
	DeviceScaleFactor float64 `yaml:"deviceScaleFactor"` // Device pixels per CSS pixel, above 0 and at most 5 (default: the browser's own)
	Mobile            bool    `yaml:"mobile"`            // Lay pages out as a phone's browser does: the viewport meta tag and overlay scrollbars (default false); touch is setDeviceEmulation's
}

// Describe names the viewport.
func (s *SetViewportStep) Describe() string {
	d := fmt.Sprintf("setViewport: %dx%d", s.Width, s.Height)
	if s.DeviceScaleFactor != 0 {
		d += " at " + strconv.FormatFloat(s.DeviceScaleFactor, 'g', -1, 64) + "x"
	}
	if s.Mobile {
		d += ", mobile"
	}
	return d
}

// validate checks the values; hasScale is whether the call named
// deviceScaleFactor.
func (s *SetViewportStep) validate(hasScale bool) error {
	for _, side := range []struct {
		name  string
		value int
	}{{"width", s.Width}, {"height", s.Height}} {
		if side.value < 1 || side.value > MaxViewportSide {
			return fmt.Errorf("setViewport: %s must be 1–%d, got %d", side.name, MaxViewportSide, side.value)
		}
	}
	// Written so that a NaN is refused too.
	if f := s.DeviceScaleFactor; hasScale && !(f > 0 && f <= MaxDeviceScaleFactor) {
		return fmt.Errorf("setViewport: deviceScaleFactor must be above 0 and at most %d, got %g", MaxDeviceScaleFactor, f)
	}
	return nil
}

// decodeSetViewport reads setViewport, which takes a mapping only.
func decodeSetViewport(s *SetViewportStep, n *yaml.Node, sourcePath string) (Step, error) {
	err := func() error {
		if n.Kind != yaml.MappingNode {
			return errors.New("setViewport needs width and height")
		}
		if err := checkKnownKeys(n, reflect.TypeOf(*s), "setViewport"); err != nil {
			return err
		}
		if err := refuseNulls(n, "setViewport: ", "give it a value or leave it out", "width", "height", "deviceScaleFactor", "mobile"); err != nil {
			return err
		}
		for _, key := range []string{"width", "height"} {
			if mapValue(n, key) == nil {
				return fmt.Errorf("setViewport needs %s", key)
			}
		}
		if err := checkWholeNumbers(n, "setViewport", "width", "height"); err != nil {
			return err
		}
		if err := n.Decode(s); err != nil {
			return err
		}
		return s.validate(mapValue(n, "deviceScaleFactor") != nil)
	}()
	if err != nil {
		return nil, wrapParseError(sourcePath, n.Line, err)
	}
	s.StepType = StepSetViewport
	return s, nil
}
