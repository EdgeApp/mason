package flow

import (
	"net/url"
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

// hasCustomScheme reports whether link has a scheme that is neither http
// nor https.
func hasCustomScheme(link string) bool {
	u, err := url.Parse(link)
	if err != nil || u.Scheme == "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	return scheme != "http" && scheme != "https"
}
