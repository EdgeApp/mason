package coredevice

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/h264"
)

// videoClock is the device's RTP clock for video: 400 ticks a frame at
// 60 fps. The sender reports agree.
const videoClock = 24000

// reorderWindow is how long a packet after a gap waits for the missing
// ones.
const reorderWindow = 25 * time.Millisecond

// rtpPacket is one RTP data packet.
type rtpPacket struct {
	PT      uint8
	Marker  bool
	Seq     uint16
	TS      uint32
	SSRC    uint32
	Payload []byte
}

// isRTCP reports whether a datagram on the media port is RTCP (RFC 5761:
// packet types 192–223 share the port with RTP).
func isRTCP(b []byte) bool { return len(b) >= 2 && b[1] >= 192 && b[1] <= 223 }

// parseRTP reads an RTP packet: its fixed header, CSRCs, the device's
// header extension and padding.
func parseRTP(b []byte) (rtpPacket, error) {
	if len(b) < 12 {
		return rtpPacket{}, fmt.Errorf("RTP packet of %d bytes", len(b))
	}
	if b[0]>>6 != 2 {
		return rtpPacket{}, fmt.Errorf("RTP version %d", b[0]>>6)
	}
	p := rtpPacket{
		PT:     b[1] & 0x7f,
		Marker: b[1]&0x80 != 0,
		Seq:    binary.BigEndian.Uint16(b[2:]),
		TS:     binary.BigEndian.Uint32(b[4:]),
		SSRC:   binary.BigEndian.Uint32(b[8:]),
	}
	n := 12 + int(b[0]&0x0f)*4
	if b[0]&0x10 != 0 {
		if len(b) < n+4 {
			return rtpPacket{}, errors.New("RTP header extension cut short")
		}
		n += 4 + int(binary.BigEndian.Uint16(b[n+2:]))*4
	}
	end := len(b)
	if b[0]&0x20 != 0 && end > 0 {
		end -= int(b[end-1])
	}
	if n > end {
		return rtpPacket{}, errors.New("RTP header runs past the packet")
	}
	p.Payload = b[n:end]
	return p, nil
}

// seqTracker extends 16-bit sequence numbers (RFC 3550 A.1).
type seqTracker struct {
	started bool
	highest uint64 // extended
}

// extend returns seq's extended value, given the highest so far, and
// moves the highest forward.
func (s *seqTracker) extend(seq uint16) uint64 {
	if !s.started {
		s.started = true
		s.highest = uint64(seq) + 1<<16 // room to go back a little
		return s.highest
	}
	base := s.highest &^ 0xffff
	ext := base | uint64(seq)
	// Pick the candidate nearest the highest: this cycle, the next or the
	// previous.
	switch d := int64(ext) - int64(s.highest); {
	case d < -0x8000:
		ext += 1 << 16
	case d > 0x8000 && ext >= 1<<16:
		ext -= 1 << 16
	}
	if ext > s.highest {
		s.highest = ext
	}
	return ext
}

// reorderer releases packets in sequence order. A packet after a gap waits
// up to reorderWindow for the missing ones; then the gap is skipped and
// reported. A packet older than what was released is dropped.
type reorderer struct {
	seq     seqTracker
	next    uint64 // extended sequence expected next; 0 before the first
	held    map[uint64]heldPacket
	dropped int
}

type heldPacket struct {
	p  rtpPacket
	at time.Time
}

// released is a reorderer's output: packets in order, and whether a gap
// came before them.
type released struct {
	p   rtpPacket
	gap bool
}

// push takes a packet that arrived at now and returns what is ready.
func (r *reorderer) push(p rtpPacket, now time.Time) []released {
	ext := r.seq.extend(p.Seq)
	if r.next == 0 {
		r.next = ext
	}
	if ext < r.next {
		r.dropped++ // late beyond the window, or a duplicate
		return r.ready(now)
	}
	if r.held == nil {
		r.held = map[uint64]heldPacket{}
	}
	if _, dup := r.held[ext]; dup {
		r.dropped++
		return r.ready(now)
	}
	r.held[ext] = heldPacket{p: p, at: now}
	return r.ready(now)
}

// ready releases the run that starts at next, and skips a gap whose first
// waiting packet has waited reorderWindow.
func (r *reorderer) ready(now time.Time) []released {
	var out []released
	gap := false
	for len(r.held) > 0 {
		if h, ok := r.held[r.next]; ok {
			delete(r.held, r.next)
			out = append(out, released{p: h.p, gap: gap})
			gap = false
			r.next++
			continue
		}
		first, at := r.firstHeld()
		if now.Sub(at) < reorderWindow {
			break
		}
		r.next = first
		gap = true
	}
	return out
}

// firstHeld is the lowest held sequence and when the oldest held packet
// arrived.
func (r *reorderer) firstHeld() (uint64, time.Time) {
	var first uint64
	var at time.Time
	for ext, h := range r.held {
		if first == 0 || ext < first {
			first = ext
		}
		if at.IsZero() || h.at.Before(at) {
			at = h.at
		}
	}
	return first, at
}

// waiting reports when the reorderer next needs ready called, or the zero
// time when nothing waits.
func (r *reorderer) waiting() time.Time {
	if len(r.held) == 0 {
		return time.Time{}
	}
	_, at := r.firstHeld()
	return at.Add(reorderWindow)
}

// assembler turns the device's H.264 RTP payloads into capture packets:
// one AVCC Video packet per RTP timestamp, after the VideoConfig the
// 0x92-tagged parameter-set payload carries.
type assembler struct {
	emit func(capture.Packet)
	// onLoss is called when a damaged or skipped unit leaves the stream
	// waiting for an IDR.
	onLoss func()

	raw      *capture.VideoFormat // the format as the device describes it
	format   *capture.VideoFormat // raw, cropped to the panel and turned
	announce bool                 // format changed: emit VideoConfig before the next unit
	rotation int                  // the display's turn; reaches format at the next IDR
	// panelW and panelH are the panel's native size (0 when unknown). The
	// device pads its frames to whole macroblocks without saying so; every
	// SPS is cropped back to the panel, from the next IDR.
	panelW, panelH int

	ts      uint32
	started bool // a unit is open at ts
	nalus   [][]byte
	fu      []byte // the FU-A NAL being reassembled
	broken  bool   // the open unit lost a packet
	needIDR bool   // drop units until the next IDR

	tsExt   tsExtender
	tsFirst uint64 // extended RTP timestamp of PTS 0
	lastPTS time.Duration
	units   int // Video packets emitted
	// rebase, after newStream, puts the next unit emitted rebaseGap after
	// the last one: a new media session's timestamps start anywhere.
	rebase    bool
	rebaseGap time.Duration
}

// newStream starts over on a new media session of the same display: its
// timestamps have nothing to do with the last session's, so the first
// unit emitted from it comes gap after the last one, and every later one
// at its own distance from that. It waits for an IDR, as the new session
// starts with one.
func (a *assembler) newStream(gap time.Duration) {
	a.started, a.nalus, a.fu, a.broken = false, nil, nil, false
	a.tsExt, a.needIDR = tsExtender{}, true
	a.rebase, a.rebaseGap = a.units > 0, gap
}

// tsExtender unwraps 32-bit RTP timestamps near the latest one.
type tsExtender struct {
	started bool
	high    uint64 // the latest extended timestamp
}

func (e *tsExtender) extend(ts uint32) uint64 {
	if !e.started {
		e.started = true
		e.high = uint64(ts) + 1<<32
		return e.high
	}
	ext := e.high&^0xffffffff | uint64(ts)
	switch d := int64(ext) - int64(e.high); {
	case d < -(1 << 31):
		ext += 1 << 32
	case d > 1<<31:
		ext -= 1 << 32
	}
	if ext > e.high {
		e.high = ext
	}
	return ext
}

// gap marks the open unit damaged, which loses it when it closes, or,
// between units, waits for an IDR at once.
func (a *assembler) gap() {
	if a.started {
		a.broken = true
		return
	}
	a.fu = nil
	a.lose()
}

// lose drops units until the next IDR and tells the source, which asks
// the device for one.
func (a *assembler) lose() {
	a.needIDR = true
	if a.onLoss != nil {
		a.onLoss()
	}
}

// newAssembler returns an assembler that waits for its first IDR.
func newAssembler(emit func(capture.Packet), onLoss func()) *assembler {
	return &assembler{emit: emit, onLoss: onLoss, needIDR: true}
}

// push takes the next packet in sequence order.
func (a *assembler) push(p rtpPacket) {
	if a.started && p.TS != a.ts {
		a.finish() // the marker was lost; close the unit anyway
	}
	if !a.started {
		a.started, a.ts, a.nalus, a.fu, a.broken = true, p.TS, nil, nil, false
	}
	a.payload(p.Payload)
	if p.Marker {
		a.finish()
	}
}

func (a *assembler) payload(b []byte) {
	if len(b) == 0 {
		return
	}
	if b[0] == 0x92 {
		a.config(b)
		return
	}
	switch t := b[0] & 0x1f; {
	case t >= 1 && t <= 23:
		a.fu = nil
		a.nalus = append(a.nalus, append([]byte(nil), b...))
	case t == 24: // STAP-A
		a.fu = nil
		for rest := b[1:]; len(rest) >= 2; {
			n := int(binary.BigEndian.Uint16(rest))
			if 2+n > len(rest) {
				a.broken = true
				return
			}
			a.nalus = append(a.nalus, append([]byte(nil), rest[2:2+n]...))
			rest = rest[2+n:]
		}
	case t == 28: // FU-A
		if len(b) < 2 {
			a.broken = true
			return
		}
		start, end := b[1]&0x80 != 0, b[1]&0x40 != 0
		switch {
		case start:
			a.fu = append([]byte{b[0]&0xe0 | b[1]&0x1f}, b[2:]...)
		case a.fu == nil:
			a.broken = true // the start was lost
			return
		default:
			a.fu = append(a.fu, b[2:]...)
		}
		if end {
			a.nalus = append(a.nalus, a.fu)
			a.fu = nil
		}
	}
}

// config reads the parameter-set payload: a 4-byte tag, then an ISO
// 'avc1' sample entry box whose 'avcC' child holds the SPS and PPS.
func (a *assembler) config(b []byte) {
	f, err := parseAVC1(b)
	if err != nil {
		a.broken = true
		return
	}
	a.raw = f
	if f = a.build(); a.format != nil && sameFormat(a.format, f) {
		return
	}
	a.format, a.announce = f, true
}

// build is the device's format cropped to the panel and turned.
func (a *assembler) build() *capture.VideoFormat {
	f := *a.raw
	f.Rotation = a.rotation
	if a.panelW > 0 && a.panelH > 0 {
		f.SPS = make([][]byte, len(a.raw.SPS))
		for i, sps := range a.raw.SPS {
			f.SPS[i], _ = h264.CropSPS(sps, a.panelW, a.panelH)
		}
		if s, err := h264.ParseSPS(f.SPS[0]); err == nil {
			f.Width, f.Height = s.Width, s.Height
		}
	}
	return &f
}

// setRotation sets the display's turn in clockwise degrees. The
// VideoConfig before the next IDR carries it: a player re-initializing on
// the new turn drops frames until a keyframe.
func (a *assembler) setRotation(degrees int) { a.rotation = degrees }

// setPanel sets the panel's native size, which the SPS is cropped to from
// the next IDR; 0x0 leaves it uncropped.
func (a *assembler) setPanel(width, height int) { a.panelW, a.panelH = width, height }

func sameFormat(x, y *capture.VideoFormat) bool {
	if x.Width != y.Width || x.Height != y.Height || x.Rotation != y.Rotation || len(x.SPS) != len(y.SPS) || len(x.PPS) != len(y.PPS) {
		return false
	}
	for i := range x.SPS {
		if !bytes.Equal(x.SPS[i], y.SPS[i]) {
			return false
		}
	}
	for i := range x.PPS {
		if !bytes.Equal(x.PPS[i], y.PPS[i]) {
			return false
		}
	}
	return true
}

// avc1Fields is the length of a VisualSampleEntry's own fields, before its
// child boxes (ISO/IEC 14496-12 12.1.3).
const avc1Fields = 78

// parseAVC1 reads a 0x92 payload into a video format whose size comes
// from the SPS.
func parseAVC1(b []byte) (*capture.VideoFormat, error) {
	if len(b) < 4+8+avc1Fields {
		return nil, errors.New("parameter-set payload is too short")
	}
	box := b[4:]
	size := int(binary.BigEndian.Uint32(box))
	if string(box[4:8]) != "avc1" || size < 8+avc1Fields || size > len(box) {
		return nil, fmt.Errorf("parameter-set payload holds no avc1 box (%q, %d bytes)", box[4:8], size)
	}
	for kids := box[8+avc1Fields : size]; len(kids) >= 8; {
		n := int(binary.BigEndian.Uint32(kids))
		if n < 8 || n > len(kids) {
			break
		}
		if string(kids[4:8]) == "avcC" {
			return parseAVCC(kids[8:n])
		}
		kids = kids[n:]
	}
	return nil, errors.New("the avc1 box has no avcC")
}

// parseAVCC reads an AVCDecoderConfigurationRecord.
func parseAVCC(r []byte) (*capture.VideoFormat, error) {
	if len(r) < 7 || r[0] != 1 {
		return nil, errors.New("bad avcC record")
	}
	if r[4]&3 != 3 {
		return nil, fmt.Errorf("avcC uses %d-byte NAL lengths, want 4", r[4]&3+1)
	}
	p := 5
	sets := func(count int) ([][]byte, error) {
		var out [][]byte
		for i := 0; i < count; i++ {
			if p+2 > len(r) {
				return nil, errors.New("avcC is truncated")
			}
			n := int(binary.BigEndian.Uint16(r[p:]))
			p += 2
			if p+n > len(r) {
				return nil, errors.New("avcC is truncated")
			}
			out = append(out, append([]byte(nil), r[p:p+n]...))
			p += n
		}
		return out, nil
	}
	f := &capture.VideoFormat{}
	var err error
	nSPS := int(r[p] & 0x1f)
	p++
	if f.SPS, err = sets(nSPS); err != nil {
		return nil, err
	}
	if p >= len(r) {
		return nil, errors.New("avcC has no PPS count")
	}
	nPPS := int(r[p])
	p++
	if f.PPS, err = sets(nPPS); err != nil {
		return nil, err
	}
	if len(f.SPS) == 0 || len(f.PPS) == 0 {
		return nil, errors.New("avcC has no SPS or PPS")
	}
	sps, err := h264.ParseSPS(f.SPS[0])
	if err != nil {
		return nil, err
	}
	f.Width, f.Height = sps.Width, sps.Height
	return f, nil
}

// finish closes the open unit and emits it when it is whole and decodable.
func (a *assembler) finish() {
	if !a.started {
		return
	}
	a.started = false
	nalus, broken := a.nalus, a.broken || a.fu != nil
	a.nalus, a.fu = nil, nil
	ext := a.tsExt.extend(a.ts)
	if broken {
		a.lose()
		return
	}
	if len(nalus) == 0 || a.format == nil {
		return
	}
	key := false
	for i, n := range nalus {
		switch h264.NALType(n) {
		case h264.NALIDR:
			key = true
		case h264.NALSPS:
			if a.panelW > 0 && a.panelH > 0 {
				nalus[i], _ = h264.CropSPS(n, a.panelW, a.panelH)
			}
		}
	}
	if a.needIDR && !key {
		return
	}
	a.needIDR = false
	switch {
	case a.units == 0:
		a.tsFirst = ext
	case a.rebase:
		// The subtraction may wrap; PTS takes the difference as signed.
		a.tsFirst = ext - uint64((a.lastPTS+max(a.rebaseGap, time.Millisecond))*videoClock/time.Second)
	}
	a.rebase = false
	pts := time.Duration(int64(ext-a.tsFirst)) * time.Second / videoClock
	if a.units > 0 && pts <= a.lastPTS {
		pts = a.lastPTS + time.Microsecond
	}
	if key {
		if f := a.build(); !sameFormat(a.format, f) {
			a.format, a.announce = f, true
		}
	}
	if a.announce {
		a.announce = false
		a.emit(capture.Packet{Kind: capture.VideoConfig, PTS: pts, Video: a.format})
	}
	a.lastPTS = pts
	a.units++
	a.emit(capture.Packet{Kind: capture.Video, PTS: pts, Key: key, Data: h264.JoinAVCC(nalus)})
}
