package flow

import (
	"strings"
	"testing"
)

func TestSwitchFrame_Parse(t *testing.T) {
	one := 1
	for y, want := range map[string]SwitchFrameStep{
		"switchFrame: https://a.test/*":                                      {URL: "https://a.test/*"},
		"switchFrame:\n  url: https://a.test/x\n  index: 1\n  timeout: 1500": {URL: "https://a.test/x", Index: &one, BaseStep: BaseStep{TimeoutMs: 1500}},
		"switchFrame:\n  selector:\n    css: iframe.pay\n  optional: true":   {Selector: Selector{CSS: "iframe.pay"}, BaseStep: BaseStep{Optional: true}},
		"switchFrame:\n  selector: Card form":                                {Selector: Selector{Text: "Card form"}},
		"switchFrame:\n  top: true":                                          {Top: true},
	} {
		s, err := ParseStep([]byte(y), "test")
		if err != nil {
			t.Errorf("%s: %v", y, err)
			continue
		}
		got := s.(*SwitchFrameStep)
		if got.Type() != StepSwitchFrame || got.URL != want.URL || got.Selector.CSS != want.Selector.CSS || got.Selector.Text != want.Selector.Text ||
			got.Top != want.Top || got.TimeoutMs != want.TimeoutMs || got.IsOptional() != want.Optional ||
			(got.Index == nil) != (want.Index == nil) || got.Index != nil && *got.Index != *want.Index {
			t.Errorf("%s: %+v", y, got)
		}
		if err := ValidateSwitchFrame(got); err != nil {
			t.Errorf("%s: %v", y, err)
		}
	}
}

func TestValidateSwitchFrame_Refuses(t *testing.T) {
	const oneOf = "exactly one of url, selector and top: true"
	i, below := 0, -1
	for _, c := range []struct {
		step SwitchFrameStep
		want string
	}{
		{SwitchFrameStep{}, oneOf},
		{SwitchFrameStep{Index: &i}, oneOf},
		{SwitchFrameStep{URL: " "}, "url is blank"},
		{SwitchFrameStep{URL: "x", Top: true}, oneOf},
		{SwitchFrameStep{URL: "x", Selector: Selector{ID: "a"}}, oneOf},
		{SwitchFrameStep{Selector: Selector{ID: "a"}, Top: true}, oneOf},
		{SwitchFrameStep{Top: true, Index: &i}, "index goes with url or selector"},
		{SwitchFrameStep{URL: "x", Index: &below}, "index must be 0 or more, got -1"},
		{SwitchFrameStep{Selector: Selector{ID: "a", Index: "1"}}, "put index beside selector"},
		{SwitchFrameStep{Selector: Selector{Role: "button"}}, "not role"},
		{SwitchFrameStep{Selector: Selector{ID: "a", Name: "b"}}, "takes only one of"},
	} {
		if err := ValidateSwitchFrame(&c.step); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%+v: %v, want %q", c.step, err, c.want)
		}
	}
}

func TestSwitchFrame_Describe(t *testing.T) {
	i := 2
	for want, s := range map[string]SwitchFrameStep{
		"switchFrame":      {},
		"switchFrame: top": {Top: true},
		"switchFrame: https://a.test/x (index 2)":                       {URL: "https://me:secret@a.test/x?token=secret#secret", Index: &i},
		"switchFrame: https://*.a.test/*":                               {URL: "https://*.a.test/*"},
		"switchFrame: (unparseable url)":                                {URL: "%zz"},
		"switchFrame: data:…":                                           {URL: "Data:text/html,<p>secret"},
		"switchFrame: https://a.test/" + strings.Repeat("x", 185) + "…": {URL: "https://a.test/" + strings.Repeat("x", 300)},
		"switchFrame: https://a.test/%zz":                               {URL: "https://me:secret@a.test/%zz"},
	} {
		if got := s.Describe(); got != want {
			t.Errorf("Describe() = %q, want %q", got, want)
		}
	}
	s := SwitchFrameStep{Selector: Selector{ID: "card"}}
	if got := s.Describe(); !strings.Contains(got, "card") {
		t.Errorf("Describe() = %q", got)
	}
}
