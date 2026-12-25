package cdp

// weburl.go (maestro-d): the navigation limit of Config.WebOnly.

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

// WebOnlyURL refuses a URL a web-only browser may not open: anything but
// http, https and about:blank. file: would read the host's files,
// chrome:, chrome-extension:, devtools: and view-source: Chrome's own
// pages, and javascript:, data: and blob: would run or render content no
// web address served. A page's own navigation to those schemes is
// Chrome's to refuse, as it refuses any web page. A host on the browser's
// own host is refused too: localhost, *.localhost, and an address
// netguard.ReasonAt refuses (loopback, unspecified, the host's own
// interface addresses, link-local 169.254.0.0/16 and fe80::/10, and the
// cloud metadata addresses netguard lists; the hub's own test switch
// netguard.EnvAllowHostPorts aside). The services
// there trust their own host (webguard.go, which refuses every connection
// the page itself makes to one, by any name).
func WebOnlyURL(raw string) error { return webOnlyURL("", raw) }

// webOnlyURL is WebOnlyURL for the browser guarded under scope, which also
// opens 127.0.0.1 at the ports of its own lease's port forwards
// (netguard.AllowForward), as its guard lets its connections.
func webOnlyURL(scope, raw string) error {
	trimmed := strings.TrimSpace(raw)
	if strings.EqualFold(trimmed, "about:blank") {
		return nil
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		// url.Parse's error quotes the whole URL; only its cause is named.
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return fmt.Errorf("this browser opens only http and https addresses: the address does not parse (%v)", err)
	}
	// Every message names the URL redacted: it may be a remote caller's
	// expanded start URL, with a password or a token in it.
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		if u.Host == "" {
			return fmt.Errorf("this browser opens only http and https addresses: %q has no host", redactedURL(u))
		}
		if refusedHost(scope, u.Hostname(), urlPort(u)) {
			return fmt.Errorf("this browser does not open %q: a remote caller's browser device reaches nothing on its own host, its link-local network, a cloud metadata address or a listed device", redactedURL(u))
		}
		return nil
	}
	return fmt.Errorf("this browser opens only http and https addresses, not %q: a remote caller's browser device never opens the host's files or the browser's own pages", redactedURL(u))
}

// redactedURL is u without its userinfo, query and fragment, which may
// hold a password or a token, for messages and the log (as
// daemon.redactedURL names an app URL).
func redactedURL(u *url.URL) string {
	r := *u
	r.User, r.RawQuery, r.ForceQuery, r.Fragment, r.RawFragment = nil, "", false, "", ""
	return r.String()
}

// RedactedURL is raw as redactedURL names it; "(unparseable url)" when raw
// does not parse.
func RedactedURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return "(unparseable url)"
	}
	return redactedURL(u)
}

// urlPort is u's port, or its scheme's default (80 for http, 443 for
// https); 0 when the port does not parse.
func urlPort(u *url.URL) int {
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil {
			return 0
		}
		return n
	}
	if strings.EqualFold(u.Scheme, "https") {
		return 443
	}
	return 80
}

// refusedHost reports whether host, at port, names an address a web-only
// browser guarded under scope may not reach: one netguard.ReasonAtScope refuses (a zoned IPv6
// literal by its address), localhost, or a name under .localhost (which
// Chrome resolves to loopback itself).
func refusedHost(scope, host string, port int) bool {
	if ip := netguard.ParseHost(host); ip != nil {
		return netguard.ReasonAtScope(scope, ip, port) != ""
	}
	h := strings.TrimSuffix(strings.ToLower(host), ".")
	return h == "localhost" || strings.HasSuffix(h, ".localhost")
}

// checkNavigation is webOnlyURL under the browser's own guard scope when
// the driver is web-only, else nil.
func (d *Driver) checkNavigation(raw string) error {
	if !d.config.WebOnly {
		return nil
	}
	return webOnlyURL(guardScope(d.config.UserDataDir), raw)
}
