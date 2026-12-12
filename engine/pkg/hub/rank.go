package hub

// rank.go: the order in which a browser selector asks the mesh's hubs. A
// selector that names features, or platform web, takes the least capable
// matching browser in the whole mesh, not the first hub's: so the hubs are
// ordered by the rank (number of features) of their least capable match,
// from the device listings the router already fans out. A hub whose listing
// shows no match is not asked; one whose listing failed is asked last.

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// ranksBrowsers reports whether sel is a selector the mesh ranks hubs for.
func ranksBrowsers(sel daemon.LeaseSelector) bool {
	return len(sel.Features) > 0 || strings.EqualFold(sel.Platform, "web")
}

// hubListing is one hub's device listing for the ranking; ok is false when
// it failed (unknown, not empty).
type hubListing struct {
	devices []daemon.DeviceInfo
	ok      bool
}

// localListing is this hub's own web device listing, from its daemon.
// Only browsers carry features, so only web devices can match, and a web
// listing runs no adb, simctl or usbmuxd discovery.
func (rt *router) localListing(r *http.Request) hubListing {
	lr := r.Clone(r.Context())
	lr.Method, lr.Body, lr.ContentLength = http.MethodGet, http.NoBody, 0
	lr.URL.Path, lr.URL.RawPath, lr.URL.RawQuery = "/v1/devices", "", "platform=web"
	rt.stripLease(lr)
	rec := rt.localCapture(lr)
	var devs daemon.DevicesResult
	if rec.status == http.StatusOK && json.Unmarshal(rec.buf.Bytes(), &devs) == nil {
		return hubListing{devices: devs.Devices, ok: true}
	}
	return hubListing{}
}

// rankFor orders hubs for sel (rankHubs). It skips the ranking when one
// hub is left (its owner takes its own least capable match), and the
// peers' listings when this hub, first in hubs, holds a match (an
// available one, for a lease) of the least rank any match can have, the
// number of distinct features asked: this hub wins that tie. Otherwise it
// fans out to the peers in hubs only, never to every linked peer.
func (rt *router) rankFor(r *http.Request, hubs []string, sel daemon.LeaseSelector, reserve bool) []string {
	if len(hubs) <= 1 {
		return hubs
	}
	self := rt.m.cfg.Name
	listed := map[string]hubListing{}
	if hubs[0] == self {
		local := rt.localListing(r)
		if local.ok && leastRank(local.devices, sel, reserve) == distinctFeatures(sel) {
			return hubs
		}
		listed[self] = local
	}
	peers := map[string]bool{}
	for _, h := range hubs {
		if h != self {
			peers[h] = true
		}
	}
	for _, res := range rt.m.fanoutTo(r.Context(), "/v1/devices", "platform=web&scope=local", peers) {
		var devs daemon.DevicesResult
		if res.err == nil && json.Unmarshal(res.body, &devs) == nil {
			listed[res.hub] = hubListing{devices: devs.Devices, ok: true}
		} else {
			listed[res.hub] = hubListing{}
		}
	}
	return rankHubs(hubs, listed, sel, reserve)
}

// distinctFeatures is how many different features sel asks for: no
// match can have fewer.
func distinctFeatures(sel daemon.LeaseSelector) int {
	seen := map[string]bool{}
	for _, f := range sel.Features {
		seen[f] = true
	}
	return len(seen)
}

// leastRank is the rank of the least capable match among devices (an
// available one for a lease, a ready one for a reservation, which never
// takes a withdrawn browser), or -1 with none.
func leastRank(devices []daemon.DeviceInfo, sel daemon.LeaseSelector, reserve bool) int {
	best := -1
	for _, d := range devices {
		if d.LocalID != "" {
			d.ID = d.LocalID
		}
		if d.Provider != "" || !sel.Matches(d) || (!reserve && !d.Available) || (reserve && !d.Ready) {
			continue
		}
		if n := len(d.Features); best < 0 || n < best {
			best = n
		}
	}
	return best
}

// rankHubs orders hubs for sel by the rank of their least capable match.
// For a lease the hubs with an available match come first, ranked over
// those; then the hubs whose matches are all held, ranked over all of them,
// so an owner still answers DEVICE_IN_USE. For a reservation every ready
// match counts, available or not (one leased now may be free in the
// window); a withdrawn browser, which no hub reserves, does not.
// Equal ranks keep hubs' order (this hub, then by RTT). A hub whose
// listing failed goes last, in that order; one with no match is dropped.
func rankHubs(hubs []string, listed map[string]hubListing, sel daemon.LeaseSelector, reserve bool) []string {
	type ranked struct {
		hub        string
		tier, rank int
	}
	var out []ranked
	for _, h := range hubs {
		l, ok := listed[h]
		if !ok || !l.ok {
			out = append(out, ranked{hub: h, tier: 2})
			continue
		}
		best, bestFree, bestReady := -1, -1, -1
		for _, d := range l.devices {
			if d.LocalID != "" {
				d.ID = d.LocalID
			}
			if d.Provider != "" || !sel.Matches(d) {
				continue
			}
			n := len(d.Features)
			if best < 0 || n < best {
				best = n
			}
			if d.Available && (bestFree < 0 || n < bestFree) {
				bestFree = n
			}
			if d.Ready && (bestReady < 0 || n < bestReady) {
				bestReady = n
			}
		}
		switch {
		case best < 0, reserve && bestReady < 0:
			// No match listed (for a reservation, none ready): not asked.
		case reserve:
			out = append(out, ranked{hub: h, rank: bestReady})
		case bestFree >= 0:
			out = append(out, ranked{hub: h, rank: bestFree})
		default:
			out = append(out, ranked{hub: h, tier: 1, rank: best})
		}
	}
	slices.SortStableFunc(out, func(a, b ranked) int {
		if a.tier != b.tier {
			return a.tier - b.tier
		}
		return a.rank - b.rank
	})
	hs := make([]string, len(out))
	for i, x := range out {
		hs[i] = x.hub
	}
	return hs
}
