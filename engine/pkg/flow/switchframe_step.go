package flow

// maestro-d: selecting the iframe of the browser's page that later steps
// work in.

import (
	"fmt"
	"net/url"
	"reflect"
	"strings"
)

// SwitchFrameStep selects an iframe of the current browser tab, cross-origin, sandboxed or nested ones included, and waits up to timeout for it to attach and finish loading. url (the bare form) is the frame's whole URL, or a pattern when it holds *, and finds a frame at any depth; selector (one of css, id, testId, name, title, or text for its aria-label or title) names an <iframe> element of the document selected now; index picks one of several matches, which otherwise fail; top: true returns to the page. Until then, or until openLink, openBrowser, launchApp, stopApp, killApp, back, openTab, switchTab or closeTab, the steps that find an element, scroll or run a script, and the hierarchy, work in the frame; points, screenshots, keys, cookies and network stay the page's. The browser (cdp) only; other drivers answer UNSUPPORTED.
type SwitchFrameStep struct {
	BaseStep `yaml:",inline"`
	URL      string   `yaml:"url"`      // The frame's URL, or a pattern with * over the whole URL
	Selector Selector `yaml:"selector"` // The <iframe> element: css, id, testId, name, title or text
	Index    *int     `yaml:"index"`    // Which match, from 0 in document order, when there are several
	Top      bool     `yaml:"top"`      // true returns to the page's top document
}

// Describe names the target; a URL is cut before its query and fragment
// and carries no user info, which may hold a token or a password.
func (s *SwitchFrameStep) Describe() string {
	var what string
	switch {
	case s.Top:
		return "switchFrame: top"
	case s.URL != "":
		what = FrameURLForLog(s.URL)
	case !s.Selector.IsEmpty():
		what = s.Selector.Describe()
	default:
		return "switchFrame"
	}
	if s.Index != nil {
		what += fmt.Sprintf(" (index %d)", *s.Index)
	}
	return "switchFrame: " + what
}

// FrameURLForLog is a frame's URL or pattern without its query, fragment
// and user info, and cut short. A data: URL holds the document itself.
func FrameURLForLog(raw string) string {
	const longest = 200
	raw = strings.TrimSpace(raw)
	if len(raw) >= 5 && strings.EqualFold(raw[:5], "data:") {
		return "data:…"
	}
	shown := withoutSecrets(raw)
	if r := []rune(shown); len(r) > longest {
		return string(r[:longest]) + "…"
	}
	return shown
}

// withoutSecrets cuts what may hold a token or a password from a URL.
func withoutSecrets(raw string) string {
	if i := strings.IndexAny(raw, "?#"); i >= 0 {
		raw = raw[:i]
	}
	if u, err := url.Parse(raw); err == nil && u.User == nil {
		return raw
	}
	scheme, rest, found := strings.Cut(raw, "://")
	if !found {
		return "(unparseable url)"
	}
	host, path, hasPath := strings.Cut(rest, "/")
	host = host[strings.LastIndex(host, "@")+1:]
	if hasPath {
		host += "/" + path
	}
	return scheme + "://" + host
}

// switchFrameSelectorKeys are the selector fields that can name an iframe.
var switchFrameSelectorKeys = map[string]bool{"css": true, "id": true, "testId": true, "name": true, "title": true, "text": true}

// ValidateSwitchFrame checks a step whose variables are expanded.
func ValidateSwitchFrame(s *SwitchFrameStep) error {
	var fields []string
	v := reflect.ValueOf(s.Selector)
	for i := 0; i < v.NumField(); i++ {
		if !v.Field(i).IsZero() {
			fields = append(fields, strings.Split(v.Type().Field(i).Tag.Get("yaml"), ",")[0])
		}
	}
	given := 0
	for _, set := range []bool{s.URL != "", len(fields) > 0, s.Top} {
		if set {
			given++
		}
	}
	if given != 1 {
		return fmt.Errorf("switchFrame needs exactly one of url, selector and top: true")
	}
	if s.URL != "" && strings.TrimSpace(s.URL) == "" {
		return fmt.Errorf("switchFrame: url is blank, or a variable in it is empty")
	}
	if s.Index != nil && s.Top {
		return fmt.Errorf("switchFrame: index goes with url or selector, not with top")
	}
	if s.Index != nil && *s.Index < 0 {
		return fmt.Errorf("switchFrame: index must be 0 or more, got %d", *s.Index)
	}
	for _, f := range fields {
		switch {
		case f == "index" || f == "nth":
			return fmt.Errorf("switchFrame: put index beside selector, not inside it")
		case !switchFrameSelectorKeys[f]:
			return fmt.Errorf("switchFrame: selector takes one of css, id, testId, name, title or text, not %s", f)
		}
	}
	if len(fields) > 1 {
		return fmt.Errorf("switchFrame: selector takes only one of css, id, testId, name, title or text, got %s", strings.Join(fields, " and "))
	}
	return nil
}
