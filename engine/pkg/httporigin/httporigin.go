// Package httporigin names a URL's origin and keeps a client's redirects on
// it. Go copies Authorization to a redirect on the same host name, whatever
// its scheme or port, so a client that sends a key follows a redirect only
// to its own origin. The mason CLI's own client (pkg/mason/client) and the
// engine's client for a node's /api/v2/test-devices (pkg/daemon) share it.
package httporigin

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

// Of is raw's scheme://host[:port], as a URL's origin: the host lower case
// and a default port dropped. Only http and https are origins.
func Of(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return "", fmt.Errorf("%s is not an http or https origin", raw)
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		port = ""
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port != "" {
		host += ":" + port
	}
	return u.Scheme + "://" + host, nil
}

// MaxRedirects is Go's own cap, which a CheckRedirect must keep itself.
const MaxRedirects = 10

// ErrTooManyRedirects is a request redirected more than MaxRedirects times.
var ErrTooManyRedirects = errors.New("stopped after 10 redirects")

// SameOnly is a CheckRedirect that follows a redirect only to origin (an
// Of result), within MaxRedirects, and refuses every other.
func SameOnly(origin string) func(next *http.Request, via []*http.Request) error {
	return func(next *http.Request, via []*http.Request) error {
		if len(via) >= MaxRedirects {
			return ErrTooManyRedirects
		}
		if to, err := Of(next.URL.String()); err != nil || to != origin {
			return fmt.Errorf("refusing a redirect to %s, another origin", next.URL.Redacted())
		}
		return nil
	}
}
