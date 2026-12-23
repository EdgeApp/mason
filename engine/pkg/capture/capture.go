// Package capture is maestro-d's screen capture core: the packets a device
// source produces, the per-device Session that fans them out to every
// viewer and recorder, and the Recorder that writes them to an MP4 file.
//
// Sources hand over device-encoded H.264 and the device's audio (AAC or
// LPCM) as they arrive; nothing here decodes or re-encodes. pkg/capture/fmp4
// wraps the samples in fragmented MP4. This package never imports
// pkg/daemon and builds on every GOOS.
package capture

import (
	"context"
	"time"
)

// Kind is a packet's kind.
type Kind uint8

// Packet kinds.
const (
	VideoConfig Kind = iota + 1 // Video holds the stream's format and parameter sets
	Video                       // Data is one AVCC sample (4-byte lengths)
	AudioConfig                 // Audio holds the audio format
	Audio                       // Data is one AAC frame, or interleaved PCM
)

func (k Kind) String() string {
	switch k {
	case VideoConfig:
		return "video-config"
	case Video:
		return "video"
	case AudioConfig:
		return "audio-config"
	case Audio:
		return "audio"
	}
	return "unknown"
}

// Packet is one unit a Source emits. Data is shared by every subscriber and
// must not be modified after emit.
type Packet struct {
	Kind  Kind
	PTS   time.Duration // device clock; monotonic per source
	Key   bool          // Video only: sync sample
	Data  []byte
	Video *VideoFormat // VideoConfig only
	// Audio is the AudioConfig's format. A source that cannot deliver the
	// audio a run asked for emits an AudioConfig with a nil Audio, so
	// subscribers stop waiting for audio and start video-only.
	Audio *AudioFormat
}

// VideoFormat is an H.264 stream's coded size and parameter sets (NAL
// units without start codes or lengths). Rotation turns the frames
// clockwise for display, 0, 90, 180 or 270 degrees: a source whose frames
// do not arrive upright sets it, and a VideoConfig that changes it gets a
// new init segment from a Mux.
type VideoFormat struct {
	Width, Height int
	SPS, PPS      [][]byte
	Rotation      int
}

// Audio codecs.
const (
	CodecAAC  = "aac"
	CodecLPCM = "lpcm"
)

// AudioFormat is an audio stream's format.
type AudioFormat struct {
	Codec         string // CodecAAC or CodecLPCM
	SampleRate    int
	Channels      int
	BitsPerSample int    // lpcm
	LittleEndian  bool   // lpcm
	Float         bool   // lpcm: IEEE 754 samples (32 or 64 bits), not integers
	ASC           []byte // aac AudioSpecificConfig
}

// StartResult is how a device's capture start ended, as an iOS capture
// device's Wait reports it.
type StartResult struct {
	// Found is true once the device may have re-enumerated on USB, also when
	// the start then failed. QuickTime sets it when the helper opened the
	// capture device (status device-found or capturing), and when the engine
	// re-enumerated the phone to learn its capture device, a run that timed
	// out or was cancelled included. A CoreDevice start leaves it false:
	// nothing re-enumerates.
	Found bool
	// At is the latest of: when the learned phone was back on USB (or when a
	// run ended that did not see it return), when those statuses arrived, and
	// when the session of a start that failed had stopped.
	At time.Time
	// Match is how the capture matched the device once capturing:
	// QuickTime's "serial", "learned" or "name", or "coredevice".
	Match string
	// Err is nil when the device can capture, else the *Unavailable that
	// says why it cannot.
	Err error
}

// Mode says when a Session runs its Source.
type Mode uint8

const (
	// OnDemand sources start with the first subscriber and stop a while
	// after the last one leaves.
	OnDemand Mode = iota
	// AlwaysOn sources run for the attachment's life, started with
	// Session.Start.
	AlwaysOn
)

// Source produces packets until ctx ends or it fails. Run returns the
// terminal error, or nil when ctx was cancelled. emit never blocks and may
// be called from several goroutines.
type Source interface {
	Run(ctx context.Context, opts Options, emit func(Packet)) error
	Mode() Mode
	// FPSControl reports whether Options.FPS is a ceiling the device
	// honours (false: the device picks its own rate).
	FPSControl() bool
}

// AudioPlanner is a Source that knows, as a run starts, whether the run
// will carry audio. A Session asks it with the first subscriber's options;
// later subscribers that ask for audio from a run without it get
// Options.Audio false. Sources that are not AudioPlanners are assumed to
// carry audio whenever a subscriber asks for it.
type AudioPlanner interface {
	PlansAudio(first Options) bool
}

// KeyframeRequester is a Source whose device sends a keyframe when asked.
// When a subscriber joins a running source, a Session asks for one and the
// joiner starts at it, after the latest configs, instead of at the cached
// frames since the last keyframe: such a device sends keyframes only when
// asked, so that run can be minutes long. RequestKeyframe must not block.
type KeyframeRequester interface {
	RequestKeyframe()
}
