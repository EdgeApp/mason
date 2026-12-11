package coredevice

import (
	"fmt"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
)

// audioClock is the audio stream's RTP clock: its sample rate.
const audioClock = 48000

// eldStreamMode is the AudioStreamMode the device answers the audio offer
// with: stereo AAC-ELD at 48 kHz in 480-sample frames, one raw access unit
// per RTP packet (no RFC 3640 AU headers). In silence the device sends a
// frame only about every half second, and its sequence numbers count the
// frames it skipped.
const eldStreamMode = 8

// eldASC is that stream's AudioSpecificConfig, which the device does not
// send: object type 39 (ELD), 48 kHz, two channels, then the
// ELDSpecificConfig with frameLengthFlag set (480), no resilience flags, no
// LD SBR and ELDEXT_TERM.
var eldASC = []byte{0xF8, 0xE6, 0x50, 0x00}

// audioFormat returns the format of an audio stream the device answered
// with mode.
func audioFormat(mode int) (*capture.AudioFormat, error) {
	if mode != eldStreamMode {
		return nil, fmt.Errorf("the device answered audio stream mode %d; only %d (AAC-ELD) is supported", mode, eldStreamMode)
	}
	return &capture.AudioFormat{Codec: capture.CodecAAC, SampleRate: audioClock, Channels: 2, ASC: eldASC}, nil
}

// audioDepacketizer turns the audio stream's packets into Audio packets on
// the video's timeline. The two streams' RTP clocks start anywhere, so the
// first frame is placed at the video timeline's time as it arrives, and
// every later one at its RTP distance from that. A lost frame, or one the
// device skipped in silence, leaves a gap.
type audioDepacketizer struct {
	emit func(capture.Packet)

	ext       tsExtender
	anchored  bool
	anchorTS  uint64 // extended RTP timestamp of the first frame emitted
	anchorPTS time.Duration
	last      uint64 // extended RTP timestamp of the latest frame emitted
}

// push takes a packet as it arrives. now gives the video timeline's time,
// false before the first video frame: audio until then is dropped, as a
// subscriber's media starts at its first keyframe anyway. A packet no
// later than the latest frame (late or repeated) is dropped.
func (d *audioDepacketizer) push(p rtpPacket, now func() (time.Duration, bool)) {
	ext := d.ext.extend(p.TS)
	if len(p.Payload) == 0 {
		return
	}
	if !d.anchored {
		at, ok := now()
		if !ok {
			return
		}
		d.anchored, d.anchorTS, d.anchorPTS = true, ext, at
	} else if ext <= d.last {
		return
	}
	d.last = ext
	pts := d.anchorPTS + time.Duration(ext-d.anchorTS)*time.Second/audioClock
	d.emit(capture.Packet{Kind: capture.Audio, PTS: pts, Data: append([]byte(nil), p.Payload...)})
}
