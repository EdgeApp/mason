package netshape

// engine.go: config.json's engine block, the cluster-wide settings Mason's
// engine reads from the configuration masond writes: the longest lease,
// how far ahead a reservation may start, and the Apple team (and bundle
// id) WebDriverAgent is signed with. maestro-d-hub and the local hubs read
// the same parser and ignore the block.

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// MinLeaseMax is the shortest lease maximum config.json may set.
const MinLeaseMax = time.Minute

// Engine is config.json's {"engine": {"leaseMax", "reservationLead",
// "wda": {"teamId", "bundleId"}}}. A zero duration is not set: the engine's
// flag or default applies.
type Engine struct {
	LeaseMax        time.Duration
	ReservationLead time.Duration
	// WDA is the team WebDriverAgent is signed with, nil without one.
	WDA *WDA
}

// WDA names the Apple team and, optionally, the bundle id WebDriverAgent is
// built with on this node.
type WDA struct {
	TeamID   string `json:"teamId"`
	BundleID string `json:"bundleId,omitempty"`
}

// engineBlock is the engine block as written.
type engineBlock struct {
	LeaseMax        string `json:"leaseMax,omitempty"`
	ReservationLead string `json:"reservationLead,omitempty"`
	WDA             *WDA   `json:"wda,omitempty"`
}

var (
	teamIDPattern   = regexp.MustCompile(`^[A-Za-z0-9]{1,32}$`)
	bundleIDPattern = regexp.MustCompile(`^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$`)
)

func (b *engineBlock) parse() (*Engine, error) {
	e := &Engine{}
	var err error
	if b.LeaseMax != "" {
		if e.LeaseMax, err = parseMinutes(b.LeaseMax); err != nil {
			return nil, fmt.Errorf("leaseMax: %w", err)
		}
	}
	if b.ReservationLead != "" {
		if e.ReservationLead, err = parseMinutes(b.ReservationLead); err != nil {
			return nil, fmt.Errorf("reservationLead: %w", err)
		}
	}
	if w := b.WDA; w != nil {
		team, bundle := strings.TrimSpace(w.TeamID), strings.TrimSpace(w.BundleID)
		if !teamIDPattern.MatchString(team) {
			return nil, errors.New("wda.teamId must be an Apple team id (letters and digits)")
		}
		if bundle != "" && (len(bundle) > 155 || !bundleIDPattern.MatchString(bundle)) {
			return nil, fmt.Errorf("wda.bundleId %q is not a bundle id (dot-separated letters, digits and -)", bundle)
		}
		e.WDA = &WDA{TeamID: team, BundleID: bundle}
	}
	return e, nil
}

// parseMinutes reads a duration such as "30m" or "8h": at least
// MinLeaseMax, in whole seconds.
func parseMinutes(v string) (time.Duration, error) {
	d, err := time.ParseDuration(strings.TrimSpace(v))
	if err != nil {
		return 0, fmt.Errorf("%q is not a duration (30m, 8h, 1h30m)", v)
	}
	if d < MinLeaseMax {
		return 0, fmt.Errorf("%q is less than %v", v, MinLeaseMax)
	}
	return d.Round(time.Second), nil
}
