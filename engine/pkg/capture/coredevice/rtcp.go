package coredevice

import (
	"encoding/binary"
	"time"
)

// RTCP packet types.
const (
	rtcpSR   = 200
	rtcpRR   = 201
	rtcpSDES = 202
	rtcpPSFB = 206
)

// receiverStats is what a receiver report says about the device's stream
// (RFC 3550 6.4.1 and A.3, A.8).
type receiverStats struct {
	seq seqTracker
	// clock is the stream's RTP clock rate, for the jitter; 0 is the
	// video's.
	clock    int64
	started  bool
	base     uint64 // first extended sequence
	highest  uint64 // highest extended sequence
	received uint64

	// For the fraction lost since the last report.
	expectedPrior, receivedPrior uint64

	// Interarrival jitter, in RTP clock units (scaled by 16 as in A.8).
	jitter      uint64
	lastTransit int64
	haveTransit bool

	// The last sender report: the middle 32 bits of its NTP time, and when
	// it arrived.
	lsr   uint32
	lsrAt time.Time
}

// packet records one RTP packet: its sequence number, its RTP timestamp
// and its arrival time.
func (s *receiverStats) packet(seq uint16, ts uint32, at time.Time) {
	ext := s.seq.extend(seq)
	if !s.started {
		s.started = true
		s.base, s.highest = ext, ext
	}
	if ext > s.highest {
		s.highest = ext
	}
	s.received++
	clock := s.clock
	if clock == 0 {
		clock = videoClock
	}
	arrival := at.UnixNano() * clock / int64(time.Second)
	transit := arrival - int64(ts)
	if s.haveTransit {
		d := transit - s.lastTransit
		if d < 0 {
			d = -d
		}
		// J += (|D| - J/16), with J kept scaled by 16.
		s.jitter += uint64(d) - (s.jitter+8)>>4
	}
	s.lastTransit, s.haveTransit = transit, true
}

// senderReport records a sender report's NTP time, which the next
// receiver report echoes.
func (s *receiverStats) senderReport(ntp uint64, at time.Time) {
	s.lsr = uint32(ntp >> 16)
	s.lsrAt = at
}

// report builds the compound receiver report and SDES the device expects
// every second: ours is the SSRC the offer set, device the device's.
func (s *receiverStats) report(ours, device uint32, now time.Time) []byte {
	var expected, lost uint64
	if s.started {
		expected = s.highest - s.base + 1
		if expected > s.received {
			lost = expected - s.received
		}
	}
	expInterval := expected - s.expectedPrior
	recInterval := s.received - s.receivedPrior
	s.expectedPrior, s.receivedPrior = expected, s.received
	var fraction uint8
	if expInterval > 0 && expInterval > recInterval {
		fraction = uint8(((expInterval - recInterval) << 8) / expInterval)
	}
	if lost > 0x7fffff {
		lost = 0x7fffff
	}
	var dlsr uint32
	if s.lsr != 0 {
		dlsr = uint32(now.Sub(s.lsrAt) * 65536 / time.Second)
	}

	b := make([]byte, 0, 32+12)
	b = append(b, 0x81, rtcpRR, 0, 7) // V=2, one report block, 8 words
	b = binary.BigEndian.AppendUint32(b, ours)
	b = binary.BigEndian.AppendUint32(b, device)
	b = append(b, fraction, byte(lost>>16), byte(lost>>8), byte(lost))
	b = binary.BigEndian.AppendUint32(b, s.extendedHighest())
	b = binary.BigEndian.AppendUint32(b, uint32(s.jitter>>4))
	b = binary.BigEndian.AppendUint32(b, s.lsr)
	b = binary.BigEndian.AppendUint32(b, dlsr)
	return append(b, sdes(ours)...)
}

// extendedHighest is the report's extended highest sequence number
// (cycles<<16 | seq). seqTracker starts a cycle up, to leave room for
// reordering.
func (s *receiverStats) extendedHighest() uint32 {
	if !s.started {
		return 0
	}
	return uint32(s.highest - 1<<16)
}

// sdes is the SDES chunk Xcode sends with each report: an empty CNAME.
func sdes(ssrc uint32) []byte {
	b := []byte{0x81, rtcpSDES, 0, 2}
	b = binary.BigEndian.AppendUint32(b, ssrc)
	return append(b, 1, 0, 0, 0) // CNAME of length 0, end, padding
}

// pli is a Picture Loss Indication (RFC 4585 6.3.1): it asks the device
// for an IDR.
func pli(ours, device uint32) []byte {
	b := []byte{0x81, rtcpPSFB, 0, 2}
	b = binary.BigEndian.AppendUint32(b, ours)
	return binary.BigEndian.AppendUint32(b, device)
}

// readRTCP walks a compound RTCP datagram and returns the NTP time of a
// sender report from ssrc, if it holds one. Malformed packets end the
// walk.
func readRTCP(b []byte, ssrc uint32) (ntp uint64, ok bool) {
	for len(b) >= 4 {
		if b[0]>>6 != 2 {
			return ntp, ok
		}
		n := (int(binary.BigEndian.Uint16(b[2:])) + 1) * 4
		if n > len(b) {
			return ntp, ok
		}
		if b[1] == rtcpSR && n >= 28 && binary.BigEndian.Uint32(b[4:]) == ssrc {
			ntp, ok = binary.BigEndian.Uint64(b[8:]), true
		}
		b = b[n:]
	}
	return ntp, ok
}
