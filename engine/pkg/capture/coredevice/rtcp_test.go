package coredevice

import (
	"bytes"
	"encoding/binary"
	"testing"
	"time"
)

// The recording's first sender report, as the device sent it: 64 bytes,
// an SR of 52 and 12 more.
func recordedSR(t *testing.T) []byte {
	t.Helper()
	for _, r := range readRecording(t, "video.rtp") {
		if isRTCP(r.Data) && r.Data[1] == rtcpSR {
			return r.Data
		}
	}
	t.Fatal("the recording has no sender report")
	return nil
}

func TestReadRTCPRecordedSR(t *testing.T) {
	sr := recordedSR(t)
	ssrc := binary.BigEndian.Uint32(sr[4:])
	ntp, ok := readRTCP(sr, ssrc)
	if !ok || ntp != binary.BigEndian.Uint64(sr[8:]) {
		t.Fatalf("ntp %x %v", ntp, ok)
	}
	if _, ok := readRTCP(sr, ssrc+1); ok {
		t.Fatal("another SSRC's report was read")
	}
	// Malformed RTCP is ignored, not fatal.
	for _, bad := range [][]byte{nil, {0x81}, {0x41, 200, 0, 1, 0, 0, 0, 0}, {0x81, 200, 0, 40, 0, 0, 0, 0}} {
		if _, ok := readRTCP(bad, ssrc); ok {
			t.Errorf("%x read as an SR", bad)
		}
	}
	// A report compound behind an RR is found.
	rr := (&receiverStats{}).report(1, 2, time.Now())
	if ntp2, ok := readRTCP(append(rr, sr...), ssrc); !ok || ntp2 != ntp {
		t.Fatal("SR behind an RR")
	}
}

func TestReceiverReport(t *testing.T) {
	var s receiverStats
	t0 := time.Unix(1000, 0)
	// Sequence 65530..65535, 0..3 with 65533 and 1 lost: 10 expected, 8
	// received. Arrival 1/60 s apart, RTP 400 apart: no jitter.
	n := 0
	for i, seq := range []uint16{65530, 65531, 65532, 65534, 65535, 0, 2, 3} {
		_ = i
		step := map[uint16]int{65530: 0, 65531: 1, 65532: 2, 65534: 4, 65535: 5, 0: 6, 2: 8, 3: 9}[seq]
		s.packet(seq, uint32(step*400), t0.Add(time.Duration(step)*time.Second/60))
		n++
	}
	s.senderReport(0x1122334455667788, t0.Add(time.Second))
	b := s.report(0xAAAAAAAA, 0xBBBBBBBB, t0.Add(1500*time.Millisecond))
	if len(b) != 32+12 {
		t.Fatalf("%d bytes", len(b))
	}
	if b[0] != 0x81 || b[1] != rtcpRR || binary.BigEndian.Uint16(b[2:]) != 7 {
		t.Fatalf("header % x", b[:4])
	}
	if binary.BigEndian.Uint32(b[4:]) != 0xAAAAAAAA || binary.BigEndian.Uint32(b[8:]) != 0xBBBBBBBB {
		t.Fatal("SSRCs")
	}
	fraction, lost := b[12], uint32(b[13])<<16|uint32(b[14])<<8|uint32(b[15])
	if lost != 2 || fraction != 2*256/10 {
		t.Fatalf("lost %d fraction %d", lost, fraction)
	}
	// One wrap: cycles 1, sequence 3.
	if hs := binary.BigEndian.Uint32(b[16:]); hs != 1<<16|3 {
		t.Fatalf("extended highest %#x", hs)
	}
	if j := binary.BigEndian.Uint32(b[20:]); j > 1 {
		t.Fatalf("jitter %d", j)
	}
	if lsr := binary.BigEndian.Uint32(b[24:]); lsr != 0x33445566 {
		t.Fatalf("LSR %#x", lsr)
	}
	if dlsr := binary.BigEndian.Uint32(b[28:]); dlsr != 65536/2 {
		t.Fatalf("DLSR %d", dlsr)
	}
	// The SDES chunk is Xcode's: an empty CNAME.
	if want := []byte{0x81, 0xca, 0, 2, 0xAA, 0xAA, 0xAA, 0xAA, 1, 0, 0, 0}; !bytes.Equal(b[32:], want) {
		t.Fatalf("SDES % x", b[32:])
	}
	// The next report's fraction covers only what came since.
	s.packet(4, 4000, t0.Add(2*time.Second))
	b = s.report(1, 2, t0.Add(2*time.Second))
	if b[12] != 0 {
		t.Fatalf("fraction since the last report %d", b[12])
	}
}

func TestReceiverReportJitter(t *testing.T) {
	var s receiverStats
	t0 := time.Unix(0, 0)
	// Packets 1/60 s apart on the wall clock, but stamped 800 apart: each
	// transit grows by 400 ticks.
	for i := 0; i < 50; i++ {
		s.packet(uint16(i), uint32(i*800), t0.Add(time.Duration(i)*time.Second/60))
	}
	b := s.report(1, 2, t0)
	if j := binary.BigEndian.Uint32(b[20:]); j < 300 || j > 400 {
		t.Fatalf("jitter %d", j)
	}
}

func TestReportBeforeAnyPacket(t *testing.T) {
	b := (&receiverStats{}).report(1, 2, time.Now())
	if hs, lost := binary.BigEndian.Uint32(b[16:]), binary.BigEndian.Uint32(b[12:]); hs != 0 || lost != 0 {
		t.Fatalf("empty report: highest %d, loss word %#x", hs, lost)
	}
}

func TestPLI(t *testing.T) {
	want := []byte{0x81, 0xce, 0, 2, 0, 0, 0, 1, 0, 0, 0, 2}
	if got := pli(1, 2); !bytes.Equal(got, want) {
		t.Fatalf("% x", got)
	}
}
