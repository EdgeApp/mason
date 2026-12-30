package daemon

import (
	"context"
	"net/http"
	"net/url"
)

// The client's port-forward routes, each under the lease that holds the
// forwards.

func forwardsPath(device string) string { return devPath(device, "/forwards") }

// CreateForward opens the port forward req asks for on device under lease.
func (c *Client) CreateForward(ctx context.Context, device, lease string, req ForwardRequest) (*Forward, error) {
	var out ForwardResult
	if e := c.callWithLease(ctx, http.MethodPost, forwardsPath(device), req, &out, lease); e != nil {
		return nil, e
	}
	return &out.Forward, nil
}

// Forwards are lease's port forwards on device.
func (c *Client) Forwards(ctx context.Context, device, lease string) ([]Forward, error) {
	var out ForwardsResult
	if e := c.callWithLease(ctx, http.MethodGet, forwardsPath(device), nil, &out, lease); e != nil {
		return nil, e
	}
	return out.Forwards, nil
}

// DeleteForward closes port forward fid of lease on device.
func (c *Client) DeleteForward(ctx context.Context, device, lease, fid string) error {
	if e := c.callWithLease(ctx, http.MethodDelete, forwardsPath(device)+"/"+url.PathEscape(fid), nil, nil, lease); e != nil {
		return e
	}
	return nil
}
