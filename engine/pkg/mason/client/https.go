// Package client is how the mason CLI reaches a Mason node: over HTTPS to a
// master's or host's /api/v2, trusted by public-key pin, or over a local
// node's control socket.
package client

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// VersionHeader carries the CLI's version on every request; a master or
// host refuses a CLI it does not accept with 426 (src/shared/cliVersion.ts).
const VersionHeader = "X-Mason-Cli-Version"

var pinPattern = regexp.MustCompile(`^sha256//[A-Za-z0-9+/]{43}=$`)

// CheckPin validates a curl-style pin, sha256//<base64 SHA-256 of the SPKI>.
func CheckPin(pin string) error {
	if !pinPattern.MatchString(pin) {
		return errors.New("expected a pin like sha256//<base64 SHA-256>")
	}
	return nil
}

// PinOf is the pin of a certificate's public key.
func PinOf(rawSubjectPublicKeyInfo []byte) string {
	sum := sha256.Sum256(rawSubjectPublicKeyInfo)
	return "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
}

// Origin is u's scheme://host[:port], as a URL's origin: the host lower
// case and a default port dropped. Only http and https are origins.
func Origin(raw string) (string, error) {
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

// Client sends requests to one origin.
type Client struct {
	origin  string
	key     string
	version string
	http    *http.Client
}

// New is a client for origin. With a pin, the TLS handshake checks the
// leaf's public key against it and nothing else; without one, system
// trust applies. key may be empty for the routes that need none.
func New(origin, pin, key, version string) (*Client, error) {
	o, err := Origin(origin)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if pin != "" {
		if err := CheckPin(pin); err != nil {
			return nil, err
		}
		if strings.HasPrefix(o, "http://") {
			return nil, fmt.Errorf("a pin needs an https origin, not %s", o)
		}
		transport.TLSClientConfig = &tls.Config{
			// The pin replaces the chain: VerifyConnection checks the key.
			InsecureSkipVerify: true, //nolint:gosec
			VerifyConnection: func(cs tls.ConnectionState) error {
				if len(cs.PeerCertificates) == 0 || PinOf(cs.PeerCertificates[0].RawSubjectPublicKeyInfo) != pin {
					return errPin
				}
				return nil
			},
		}
	}
	return &Client{origin: o, key: key, version: version, http: &http.Client{Transport: transport, Timeout: 5 * time.Minute}}, nil
}

var errPin = errors.New("the server certificate does not match the pin")

// Origin is the origin the client sends to.
func (c *Client) Origin() string { return c.origin }

// Response is an answer's status and body.
type Response struct {
	Status int
	Body   []byte
}

// OK reports a 2xx status.
func (r *Response) OK() bool { return r.Status >= 200 && r.Status < 300 }

// VersionRefused is a 426: the node does not accept this CLI's version.
type VersionRefused struct {
	Message string
	Oldest  string
	Version string
}

func (e *VersionRefused) Error() string {
	if e.Oldest != "" && !strings.Contains(e.Message, "("+e.Oldest+")") {
		return fmt.Sprintf("%s The oldest mason it accepts is %s.", e.Message, e.Oldest)
	}
	return e.Message
}

// UserAgent is what every request names itself as.
func (c *Client) UserAgent() string {
	return fmt.Sprintf("mason-cli/%s (%s/%s)", c.version, runtime.GOOS, runtime.GOARCH)
}

// Do sends one request and reads the whole answer. Every request carries
// the key, the CLI's version and its User-Agent. A 426 is a
// *VersionRefused; a connection or pin failure names the origin.
func (c *Client) Do(ctx context.Context, method, path string, body []byte, contentType string) (*Response, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.origin+path, rd)
	if err != nil {
		return nil, err
	}
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	req.Header.Set(VersionHeader, c.version)
	req.Header.Set("User-Agent", c.UserAgent())
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := c.http.Do(req)
	if err != nil {
		if errors.Is(err, errPin) {
			return nil, fmt.Errorf("%s: %w", c.origin, errPin)
		}
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return nil, fmt.Errorf("cannot reach %s: %w", c.origin, err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, fmt.Errorf("%s: reading the answer: %w", c.origin, err)
	}
	if res.StatusCode == http.StatusUpgradeRequired {
		refused := &VersionRefused{}
		if json.Unmarshal(data, refused) != nil || refused.Message == "" {
			refused.Message = fmt.Sprintf("%s refuses this mason CLI (%s): HTTP 426. Run `mason update`.", c.origin, c.version)
		}
		return nil, refused
	}
	return &Response{Status: res.StatusCode, Body: data}, nil
}

// UnmarshalJSON reads a 426 body, {error, oldest, version}.
func (e *VersionRefused) UnmarshalJSON(data []byte) error {
	var v struct {
		Error   string `json:"error"`
		Oldest  string `json:"oldest"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &v); err != nil {
		return err
	}
	*e = VersionRefused{Message: v.Error, Oldest: v.Oldest, Version: v.Version}
	return nil
}

// StatusError is an error answer: it prints as HTTP <status>: <error>.
type StatusError struct {
	Status  int
	Message string
	Body    []byte
}

func (e *StatusError) Error() string {
	if e.Message == "" {
		return fmt.Sprintf("HTTP %d", e.Status)
	}
	return fmt.Sprintf("HTTP %d: %s", e.Status, e.Message)
}

// AsStatusError is the error a non-2xx answer stands for.
func AsStatusError(r *Response) *StatusError {
	var e struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(r.Body, &e)
	return &StatusError{Status: r.Status, Message: e.Error, Body: r.Body}
}

// JSON sends in (when not nil) as JSON and reads a 2xx answer into out
// (when not nil). Any other status is a *StatusError.
func (c *Client) JSON(ctx context.Context, method, path string, in, out any) error {
	var body []byte
	contentType := ""
	if in != nil {
		var err error
		if body, err = json.Marshal(in); err != nil {
			return err
		}
		contentType = "application/json"
	}
	res, err := c.Do(ctx, method, path, body, contentType)
	if err != nil {
		return err
	}
	if !res.OK() {
		return AsStatusError(res)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(res.Body, out); err != nil {
		return fmt.Errorf("%s%s: the answer is not the JSON expected: %w", c.origin, path, err)
	}
	return nil
}
