package netshape

// browsers.go: config.json's browsers block, the number of browser devices
// a node's engine offers for each capability set. masond writes it from the
// counts its Settings → Test devices form saves; the engine lists that many
// browsers of each set its probe supports (pkg/browsers).

import "fmt"

// MaxBrowsers is the most browsers config.json may ask for in one set.
const MaxBrowsers = 16

// Browsers is config.json's {"browsers": {"generic", "gpu", "videoDecode",
// "hevc"}}: a count from 0 to MaxBrowsers per capability set. A missing key
// is 0.
type Browsers struct {
	Generic     int `json:"generic"`
	GPU         int `json:"gpu"`
	VideoDecode int `json:"videoDecode"`
	HEVC        int `json:"hevc"`
}

// Total is the number of browsers the block asks for.
func (b Browsers) Total() int { return b.Generic + b.GPU + b.VideoDecode + b.HEVC }

// browsersBlock is the block as written: a missing key reads 0.
type browsersBlock struct {
	Generic     *int `json:"generic,omitempty"`
	GPU         *int `json:"gpu,omitempty"`
	VideoDecode *int `json:"videoDecode,omitempty"`
	HEVC        *int `json:"hevc,omitempty"`
}

func (b *browsersBlock) parse() (Browsers, error) {
	var out Browsers
	for _, f := range []struct {
		name string
		in   *int
		out  *int
	}{
		{"generic", b.Generic, &out.Generic},
		{"gpu", b.GPU, &out.GPU},
		{"videoDecode", b.VideoDecode, &out.VideoDecode},
		{"hevc", b.HEVC, &out.HEVC},
	} {
		if f.in == nil {
			continue
		}
		if *f.in < 0 || *f.in > MaxBrowsers {
			return Browsers{}, fmt.Errorf("%s: %d is not a count from 0 to %d", f.name, *f.in, MaxBrowsers)
		}
		*f.out = *f.in
	}
	return out, nil
}
