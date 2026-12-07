package flow

import (
	"regexp"
	"strings"
)

// AndroidPackage is the package an Android driver sends the link to, and
// whether the step named it. The step's appId always wins. Otherwise a
// custom-scheme link without browser: true takes DefaultAppID; an
// http(s) link, a link with no scheme, or browser: true takes none.
func (s *OpenLinkStep) AndroidPackage() (pkg string, explicit bool) {
	if s.AppID != "" {
		return s.AppID, true
	}
	if s.DefaultAppID == "" || (s.Browser != nil && *s.Browser) || !hasCustomScheme(s.Link) {
		return "", false
	}
	return s.DefaultAppID, false
}

// linkScheme matches an RFC 3986 scheme and the colon after it.
var linkScheme = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9+.-]*):`)

// hasCustomScheme reports whether link starts with a scheme that is
// neither http nor https. Only the scheme is read, so a link whose rest
// does not parse as a URL (edge://pay/%zz) still has its scheme.
func hasCustomScheme(link string) bool {
	m := linkScheme.FindStringSubmatch(link)
	if m == nil {
		return false
	}
	scheme := strings.ToLower(m[1])
	return scheme != "http" && scheme != "https"
}
