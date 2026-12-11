package coredevice

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/h264"
)

// readRecording reads a recording writeRecording made.
func readRecording(t testing.TB, name string) []rtpRecord {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	var out []rtpRecord
	for len(b) > 0 {
		if len(b) < 6 {
			t.Fatalf("%s: trailing %d bytes", name, len(b))
		}
		at := time.Duration(binary.BigEndian.Uint32(b)) * time.Microsecond
		n := int(binary.BigEndian.Uint16(b[4:]))
		out = append(out, rtpRecord{At: at, Data: b[6 : 6+n]})
		b = b[6+n:]
	}
	return out
}

// rtpBytes builds an RTP packet the way the device sends it: the fixed
// header, the one-word 0x9011 extension, then payload.
func rtpBytes(seq uint16, ts uint32, marker bool, payload []byte) []byte {
	b := []byte{0x90, payloadTypeAVC}
	if marker {
		b[1] |= 0x80
	}
	b = binary.BigEndian.AppendUint16(b, seq)
	b = binary.BigEndian.AppendUint32(b, ts)
	b = binary.BigEndian.AppendUint32(b, 0x64e2e85c)
	b = append(b, 0x90, 0x11, 0, 1, 0, 1, 0, 1)
	return append(b, payload...)
}

func pkt(t testing.TB, seq uint16, ts uint32, marker bool, payload []byte) rtpPacket {
	t.Helper()
	p, err := parseRTP(rtpBytes(seq, ts, marker, payload))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// fixtureParams returns the SPS and PPS of the recording's 0x92 payload.
func fixtureParams(t testing.TB) (sps, pps []byte, payload []byte) {
	t.Helper()
	for _, r := range readRecording(t, "video.rtp") {
		if isRTCP(r.Data) {
			continue
		}
		p, err := parseRTP(r.Data)
		if err != nil {
			t.Fatal(err)
		}
		if len(p.Payload) > 0 && p.Payload[0] == 0x92 {
			f, err := parseAVC1(p.Payload)
			if err != nil {
				t.Fatal(err)
			}
			return f.SPS[0], f.PPS[0], p.Payload
		}
	}
	t.Fatal("the recording has no parameter-set payload")
	return nil, nil, nil
}

// configPayload wraps sps and pps the way the device does: a 4-byte tag,
// then an avc1 sample entry holding an avcC.
func configPayload(sps, pps []byte) []byte {
	avcc := []byte{1, sps[1], sps[2], sps[3], 0xff, 0xe1}
	avcc = binary.BigEndian.AppendUint16(avcc, uint16(len(sps)))
	avcc = append(avcc, sps...)
	avcc = append(avcc, 1)
	avcc = binary.BigEndian.AppendUint16(avcc, uint16(len(pps)))
	avcc = append(avcc, pps...)
	child := binary.BigEndian.AppendUint32(nil, uint32(8+len(avcc)))
	child = append(append(child, "avcC"...), avcc...)
	fields := make([]byte, avc1Fields)
	entry := binary.BigEndian.AppendUint32(nil, uint32(8+len(fields)+len(child)))
	entry = append(append(append(entry, "avc1"...), fields...), child...)
	return append([]byte{0x92, 0xe6, 0xc0, 0xa3}, entry...)
}

// nal is a NAL unit of type typ with a body.
func nal(typ byte, body ...byte) []byte { return append([]byte{0x60 | typ}, body...) }

// fuA splits a NAL unit into FU-A payloads of at most size body bytes.
func fuA(n []byte, size int) [][]byte {
	ind := n[0]&0xe0 | 28
	var out [][]byte
	body := n[1:]
	for i := 0; i < len(body); i += size {
		end := min(i+size, len(body))
		h := n[0] & 0x1f
		if i == 0 {
			h |= 0x80
		}
		if end == len(body) {
			h |= 0x40
		}
		out = append(out, append([]byte{ind, h}, body[i:end]...))
	}
	return out
}

type collector struct {
	pk     []capture.Packet
	losses int
}

func (c *collector) asm() *assembler {
	return newAssembler(func(p capture.Packet) { c.pk = append(c.pk, p) }, func() { c.losses++ })
}

func (c *collector) videos() []capture.Packet {
	var out []capture.Packet
	for _, p := range c.pk {
		if p.Kind == capture.Video {
			out = append(out, p)
		}
	}
	return out
}

func TestParseRTP(t *testing.T) {
	b := rtpBytes(7, 400, true, []byte{0x41, 1, 2})
	p, err := parseRTP(b)
	if err != nil {
		t.Fatal(err)
	}
	if p.Seq != 7 || p.TS != 400 || !p.Marker || p.PT != payloadTypeAVC || p.SSRC != 0x64e2e85c || !bytes.Equal(p.Payload, []byte{0x41, 1, 2}) {
		t.Fatalf("%+v", p)
	}
	// A CSRC and padding.
	c := []byte{0xa1, 0x7b, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0xaa, 0xbb, 0, 2}
	p, err = parseRTP(c)
	if err != nil || !bytes.Equal(p.Payload, []byte{0xaa, 0xbb}) {
		t.Fatalf("csrc/padding: %+v %v", p, err)
	}
	for name, bad := range map[string][]byte{
		"short":     {0x80, 0x7b},
		"version":   append([]byte{0x40}, make([]byte, 11)...),
		"extension": append([]byte{0x90, 0x7b}, make([]byte, 12)...)[:14],
		"past end":  {0x90, 0x7b, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2, 0x90, 0x11, 0, 9},
	} {
		if _, err := parseRTP(bad); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
	if !isRTCP([]byte{0x81, 200}) || isRTCP([]byte{0x80, 0x7b}) || isRTCP([]byte{0x80}) {
		t.Error("isRTCP")
	}
}

func TestSeqTrackerWraps(t *testing.T) {
	var s seqTracker
	a := s.extend(65534)
	b := s.extend(65535)
	c := s.extend(0)
	d := s.extend(65533) // late, from before the wrap
	e := s.extend(1)
	if b != a+1 || c != a+2 || d != a-1 || e != a+3 || s.highest != e {
		t.Fatalf("%d %d %d %d %d", a, b, c, d, e)
	}
	// A jump of more than half the cycle reads as a late packet from the
	// previous cycle, and does not move the highest.
	var r seqTracker
	x := r.extend(10)
	if y := r.extend(40000); y != x-(65536-39990) || r.highest != x {
		t.Fatalf("jump: %d from %d", y, x)
	}
}

func TestReorderer(t *testing.T) {
	var r reorderer
	t0 := time.Unix(100, 0)
	seqs := func(rs []released) (out []uint16, gaps []bool) {
		for _, x := range rs {
			out = append(out, x.p.Seq)
			gaps = append(gaps, x.gap)
		}
		return
	}
	if got, _ := seqs(r.push(pkt(t, 65534, 0, false, nil), t0)); len(got) != 1 {
		t.Fatalf("first %v", got)
	}
	// 0 arrives before 65535: held until 65535 comes.
	if got, _ := seqs(r.push(pkt(t, 0, 0, false, nil), t0)); len(got) != 0 {
		t.Fatalf("held %v", got)
	}
	if w := r.waiting(); !w.Equal(t0.Add(reorderWindow)) {
		t.Fatalf("waiting %v", w)
	}
	got, gaps := seqs(r.push(pkt(t, 65535, 0, false, nil), t0.Add(10*time.Millisecond)))
	if len(got) != 2 || got[0] != 65535 || got[1] != 0 || gaps[0] || gaps[1] {
		t.Fatalf("reordered %v %v", got, gaps)
	}
	if !r.waiting().IsZero() {
		t.Fatal("still waiting")
	}
	// 2 arrives, 1 never does: released with a gap after the window.
	t1 := t0.Add(time.Second)
	if got, _ := seqs(r.push(pkt(t, 2, 0, false, nil), t1)); len(got) != 0 {
		t.Fatalf("gap held %v", got)
	}
	if got, _ := seqs(r.ready(t1.Add(reorderWindow - time.Millisecond))); len(got) != 0 {
		t.Fatalf("released early %v", got)
	}
	got, gaps = seqs(r.ready(t1.Add(reorderWindow)))
	if len(got) != 1 || got[0] != 2 || !gaps[0] {
		t.Fatalf("after window %v %v", got, gaps)
	}
	// 1 arrives late, and 2 again: both dropped.
	r.push(pkt(t, 1, 0, false, nil), t1.Add(time.Second))
	r.push(pkt(t, 3, 0, false, nil), t1.Add(time.Second))
	r.push(pkt(t, 3, 0, false, nil), t1.Add(time.Second))
	if r.dropped != 2 {
		t.Fatalf("dropped %d", r.dropped)
	}
	// A held duplicate is dropped too.
	r.push(pkt(t, 6, 0, false, nil), t1.Add(time.Second))
	r.push(pkt(t, 6, 0, false, nil), t1.Add(time.Second))
	if r.dropped != 3 {
		t.Fatalf("held duplicate: dropped %d", r.dropped)
	}
}

// The recorded stream assembles into one Video packet per marked unit,
// after a VideoConfig whose SPS gives the size.
func TestAssembleRecording(t *testing.T) {
	var c collector
	a := c.asm()
	var r reorderer
	t0 := time.Unix(0, 0)
	markers, keys := 0, 0
	for _, rec := range readRecording(t, "video.rtp") {
		if isRTCP(rec.Data) {
			continue
		}
		p, err := parseRTP(rec.Data)
		if err != nil {
			t.Fatal(err)
		}
		if p.Marker {
			markers++
		}
		if p.Payload[0]&0x1f == 28 && p.Payload[1]&0x9f == 0x85 {
			keys++
		}
		for _, x := range r.push(p, t0.Add(rec.At)) {
			a.push(x.p)
		}
	}
	vs := c.videos()
	if c.pk[0].Kind != capture.VideoConfig || len(vs) != markers || c.losses != 0 {
		t.Fatalf("first %v, %d videos for %d markers, %d losses", c.pk[0].Kind, len(vs), markers, c.losses)
	}
	f := c.pk[0].Video
	if f.Width != 1184 || f.Height != 2576 {
		t.Fatalf("size %dx%d", f.Width, f.Height)
	}
	if codec, err := capture.VideoCodec(f); err != nil || !strings.HasPrefix(codec, "avc3.") {
		t.Fatalf("codec %q %v", codec, err)
	}
	gotKeys := 0
	var last time.Duration = -1
	for i, v := range vs {
		if v.PTS <= last {
			t.Fatalf("unit %d PTS %v after %v", i, v.PTS, last)
		}
		last = v.PTS
		nalus, err := h264.SplitAVCC(v.Data)
		if err != nil {
			t.Fatal(err)
		}
		idr := false
		for _, n := range nalus {
			idr = idr || h264.NALType(n) == h264.NALIDR
		}
		if v.Key != idr {
			t.Fatalf("unit %d Key %v, IDR %v", i, v.Key, idr)
		}
		if v.Key {
			gotKeys++
		}
	}
	if vs[0].PTS != 0 || !vs[0].Key || gotKeys != keys {
		t.Fatalf("first PTS %v key %v; %d keys, want %d", vs[0].PTS, vs[0].Key, gotKeys, keys)
	}
	// 24 kHz: the recording spans about its wall-clock length.
	if span := vs[len(vs)-1].PTS; span < 2*time.Second || span > 4*time.Second {
		t.Fatalf("span %v", span)
	}
}

func TestAssembleUnits(t *testing.T) {
	sps, pps, _ := fixtureParams(t)
	cfg := configPayload(sps, pps)
	idr := nal(5, bytes.Repeat([]byte{1}, 50)...)
	var c collector
	a := c.asm()
	// A P frame before any config or IDR is dropped.
	a.push(pkt(t, 1, 0, true, nal(1, 9)))
	// Config, then an IDR in FU-A pieces, with an SEI in a STAP-A.
	sei := nal(6, 7)
	stap := []byte{24}
	stap = binary.BigEndian.AppendUint16(stap, uint16(len(sei)))
	stap = append(stap, sei...)
	a.push(pkt(t, 2, 400, false, cfg))
	a.push(pkt(t, 3, 400, false, stap))
	parts := fuA(idr, 20)
	for i, part := range parts {
		a.push(pkt(t, uint16(4+i), 400, i == len(parts)-1, part))
	}
	// A single-NAL P frame.
	a.push(pkt(t, 10, 800, true, nal(1, 9)))
	// A unit whose marker was lost closes when the next timestamp starts.
	a.push(pkt(t, 11, 1200, false, nal(1, 8)))
	a.push(pkt(t, 12, 1600, true, nal(1, 7)))
	vs := c.videos()
	if len(c.pk) != 5 || c.pk[0].Kind != capture.VideoConfig || len(vs) != 4 {
		t.Fatalf("packets %+v", c.pk)
	}
	nalus, _ := h264.SplitAVCC(vs[0].Data)
	if !vs[0].Key || len(nalus) != 2 || !bytes.Equal(nalus[0], sei) || !bytes.Equal(nalus[1], idr) {
		t.Fatalf("IDR unit %v %x", vs[0].Key, vs[0].Data)
	}
	want := []time.Duration{0, time.Second / 60, 2 * time.Second / 60, 3 * time.Second / 60}
	for i, v := range vs {
		if v.PTS != want[i] || (i > 0 && v.Key) {
			t.Fatalf("unit %d PTS %v key %v", i, v.PTS, v.Key)
		}
	}
	// The same config again emits nothing; a changed SPS (another level)
	// emits a VideoConfig before its IDR.
	a.push(pkt(t, 13, 2000, false, cfg))
	a.push(pkt(t, 14, 2000, true, idr))
	sps2 := append([]byte(nil), sps...)
	sps2[3]++
	a.push(pkt(t, 15, 2400, false, configPayload(sps2, pps)))
	a.push(pkt(t, 16, 2400, true, idr))
	tail := c.pk[5:]
	if len(tail) != 3 || tail[0].Kind != capture.Video || tail[1].Kind != capture.VideoConfig || !bytes.Equal(tail[1].Video.SPS[0], sps2) || !tail[2].Key {
		t.Fatalf("format change %+v", tail)
	}
	if c.losses != 0 {
		t.Fatalf("losses %d", c.losses)
	}
}

func TestAssembleLoss(t *testing.T) {
	sps, pps, _ := fixtureParams(t)
	idr := nal(5, bytes.Repeat([]byte{1}, 50)...)
	var c collector
	a := c.asm()
	a.push(pkt(t, 1, 0, false, configPayload(sps, pps)))
	a.push(pkt(t, 2, 0, true, idr))
	// A gap inside a unit drops it and every P frame until the next IDR.
	parts := fuA(nal(1, bytes.Repeat([]byte{2}, 40)...), 10)
	a.push(pkt(t, 3, 400, false, parts[0]))
	a.gap()
	a.push(pkt(t, 5, 400, true, parts[2]))
	a.push(pkt(t, 6, 800, true, nal(1, 3)))
	if c.losses != 1 || len(c.videos()) != 1 {
		t.Fatalf("after gap: %d losses, %d videos", c.losses, len(c.videos()))
	}
	// A FU-A continuation whose start was lost damages its unit too.
	a.push(pkt(t, 7, 1200, true, parts[1]))
	if c.losses != 2 {
		t.Fatalf("lost start: %d losses", c.losses)
	}
	// A unit that ends inside a FU-A is damaged.
	a.push(pkt(t, 8, 1600, true, parts[0]))
	if c.losses != 3 {
		t.Fatalf("open FU-A: %d losses", c.losses)
	}
	a.push(pkt(t, 9, 2000, true, idr))
	a.push(pkt(t, 10, 2400, true, nal(1, 4)))
	vs := c.videos()
	if len(vs) != 3 || !vs[1].Key || vs[2].Key {
		t.Fatalf("recovered %d videos", len(vs))
	}
	// Malformed payloads damage their unit.
	for _, bad := range [][]byte{{28}, {24, 0, 9, 1}, {0x92, 1, 2, 3}} {
		before := c.losses
		a.push(pkt(t, 11, 2800, true, bad))
		if c.losses != before+1 {
			t.Errorf("payload %x was not a loss", bad)
		}
	}
	// A gap between units waits for an IDR without a damaged unit.
	a.push(pkt(t, 12, 3200, true, idr))
	a.gap()
	a.push(pkt(t, 14, 3600, true, nal(1, 5)))
	if v := c.videos(); len(v) != 4 {
		t.Fatalf("after a gap between units: %d videos", len(v))
	}
}

func TestAssembleTimestampWrap(t *testing.T) {
	sps, pps, _ := fixtureParams(t)
	idr := nal(5, 1)
	var c collector
	a := c.asm()
	a.push(pkt(t, 1, 0xffffff00, false, configPayload(sps, pps)))
	a.push(pkt(t, 2, 0xffffff00, true, idr))
	a.push(pkt(t, 3, 0x00000090, true, nal(1, 2)))
	// A unit stamped before the last one still moves forward.
	a.push(pkt(t, 4, 0x00000010, true, nal(1, 3)))
	vs := c.videos()
	if len(vs) != 3 || vs[1].PTS != 400*time.Second/videoClock || vs[2].PTS <= vs[1].PTS {
		t.Fatalf("%v %v %v", vs[0].PTS, vs[1].PTS, vs[2].PTS)
	}
}

func TestParseAVC1Errors(t *testing.T) {
	sps, pps, payload := fixtureParams(t)
	if _, err := parseAVC1(payload[:20]); err == nil {
		t.Error("short")
	}
	bad := append([]byte(nil), payload...)
	copy(bad[8:12], "mp4v")
	if _, err := parseAVC1(bad); err == nil || !strings.Contains(err.Error(), "no avc1") {
		t.Errorf("type: %v", err)
	}
	// An avc1 box without an avcC child.
	noKid := configPayload(sps, pps)
	copy(noKid[4+8+avc1Fields+4:], "abcd")
	if _, err := parseAVC1(noKid); err == nil || !strings.Contains(err.Error(), "no avcC") {
		t.Errorf("no avcC: %v", err)
	}
	for name, rec := range map[string][]byte{
		"version":    {0, 0x64, 0, 0x33, 0xff, 0xe1},
		"lengths":    {1, 0x64, 0, 0x33, 0xfd, 0xe1, 0, 1, 0x67, 1, 0, 1, 0x68},
		"sps cut":    {1, 0x64, 0, 0x33, 0xff, 0xe1, 0, 9, 0x67},
		"no pps":     append(append([]byte{1, 0x64, 0, 0x33, 0xff, 0xe1, 0, byte(len(sps))}, sps...), 0),
		"pps count":  append([]byte{1, 0x64, 0, 0x33, 0xff, 0xe1, 0, byte(len(sps))}, sps...),
		"bad sps":    {1, 0x64, 0, 0x33, 0xff, 0xe1, 0, 2, 0x68, 1, 1, 0, 1, 0x68},
		"pps cut":    append(append([]byte{1, 0x64, 0, 0x33, 0xff, 0xe1, 0, byte(len(sps))}, sps...), 1, 0, 9),
		"pps length": append(append([]byte{1, 0x64, 0, 0x33, 0xff, 0xe1, 0, byte(len(sps))}, sps...), 1, 0),
	} {
		if _, err := parseAVCC(rec); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
}

func TestSameFormat(t *testing.T) {
	a := &capture.VideoFormat{Width: 1, Height: 2, SPS: [][]byte{{1}}, PPS: [][]byte{{2}}}
	for _, b := range []*capture.VideoFormat{
		{Width: 9, Height: 2, SPS: [][]byte{{1}}, PPS: [][]byte{{2}}},
		{Width: 1, Height: 2, SPS: [][]byte{{3}}, PPS: [][]byte{{2}}},
		{Width: 1, Height: 2, SPS: [][]byte{{1}}, PPS: [][]byte{{4}}},
		{Width: 1, Height: 2, SPS: [][]byte{{1}}, PPS: [][]byte{{2}}, Rotation: 90},
	} {
		if sameFormat(a, b) {
			t.Errorf("%+v same as %+v", b, a)
		}
	}
	if !sameFormat(a, &capture.VideoFormat{Width: 1, Height: 2, SPS: [][]byte{{1}}, PPS: [][]byte{{2}}}) {
		t.Error("equal formats differ")
	}
}

// The display's turn: set before the first config, the first VideoConfig
// carries it; set mid-stream, the VideoConfig with it waits for the next
// IDR, and the P frames before that keep the old turn.
func TestAssembleRotation(t *testing.T) {
	sps, pps, _ := fixtureParams(t)
	var c collector
	a := c.asm()
	a.setRotation(270)
	seq := uint16(0)
	unit := func(ts uint32, payloads ...[]byte) {
		for i, pl := range payloads {
			seq++
			a.push(pkt(t, seq, ts, i == len(payloads)-1, pl))
		}
	}
	unit(0, configPayload(sps, pps), nal(5, 1))
	unit(400, nal(1, 2))
	a.setRotation(0)
	unit(800, nal(1, 3))                           // a P frame: still turned
	unit(1200, nal(5, 4))                          // the IDR: upright from here
	unit(1600, configPayload(sps, pps), nal(5, 5)) // the same config again: nothing new
	a.finish()
	var kinds []string
	var rots []int
	for _, p := range c.pk {
		switch p.Kind {
		case capture.VideoConfig:
			kinds = append(kinds, "config")
			rots = append(rots, p.Video.Rotation)
		case capture.Video:
			if p.Key {
				kinds = append(kinds, "I")
			} else {
				kinds = append(kinds, "P")
			}
		}
	}
	if got := strings.Join(kinds, " "); got != "config I P P config I I" {
		t.Fatalf("packets %s", got)
	}
	if rots[0] != 270 || rots[1] != 0 {
		t.Fatalf("rotations %v", rots)
	}
}

// A new media session's timestamps start anywhere: its first IDR comes the
// given gap after the last frame, later units keep their distance, and
// units before that IDR are dropped. A new stream before any frame needs
// no rebase.
func TestAssembleNewStream(t *testing.T) {
	sps, pps, _ := fixtureParams(t)
	var c collector
	a := c.asm()
	a.newStream(time.Hour) // nothing emitted yet: the first IDR is PTS 0
	seq := uint16(0)
	unit := func(ts uint32, payloads ...[]byte) {
		for i, pl := range payloads {
			seq++
			a.push(pkt(t, seq, ts, i == len(payloads)-1, pl))
		}
	}
	unit(4_000_000_000, configPayload(sps, pps), nal(5, 1))
	unit(4_000_000_000+2400, nal(1, 2)) // 100 ms
	a.newStream(500 * time.Millisecond)
	unit(7, nal(1, 3))      // before the new session's IDR: dropped
	unit(9, nal(5, 4))      // 600 ms
	unit(9+4800, nal(1, 5)) // 800 ms
	a.newStream(0)          // at least a millisecond apart
	unit(3_000_000_000, nal(5, 6))
	a.finish()
	var pts []time.Duration
	for _, p := range c.pk {
		if p.Kind == capture.Video {
			pts = append(pts, p.PTS)
		}
	}
	want := []time.Duration{0, 100 * time.Millisecond, 600 * time.Millisecond, 800 * time.Millisecond, 801 * time.Millisecond}
	if !reflect.DeepEqual(pts, want) {
		t.Fatalf("PTS %v, want %v", pts, want)
	}
}

// The device pads its frames to whole macroblocks without saying so: the
// SPS of every VideoConfig, and any SPS inside a unit, is cropped to the
// panel. Without a panel size the device's own SPS passes; a panel learned
// mid-stream reaches the format at the next IDR.
func TestAssemblePanelCrop(t *testing.T) {
	sps, pps, _ := fixtureParams(t)
	var c collector
	a := c.asm()
	seq := uint16(0)
	unit := func(ts uint32, payloads ...[]byte) {
		for i, pl := range payloads {
			seq++
			a.push(pkt(t, seq, ts, i == len(payloads)-1, pl))
		}
	}
	unit(0, configPayload(sps, pps), nal(5, 1))
	a.setPanel(1179, 2556)
	unit(400, nal(1, 2))                              // a P frame: still the device's size
	unit(800, append([]byte(nil), sps...), nal(5, 3)) // an IDR with its SPS in band
	a.finish()
	var sizes []string
	for _, p := range c.pk {
		if p.Kind == capture.VideoConfig {
			sizes = append(sizes, fmt.Sprintf("%dx%d", p.Video.Width, p.Video.Height))
		}
	}
	if got := strings.Join(sizes, " "); got != "1184x2576 1178x2556" {
		t.Fatalf("configs %s", got)
	}
	cropped, _ := h264.CropSPS(sps, 1179, 2556)
	last := c.pk[len(c.pk)-1]
	nalus, err := h264.SplitAVCC(last.Data)
	if err != nil || len(nalus) != 2 || !bytes.Equal(nalus[0], cropped) {
		t.Fatalf("in-band SPS %x, %v", nalus, err)
	}
}
