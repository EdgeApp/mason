package h264_test

import (
	"bytes"
	"encoding/hex"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/capture/h264"
)

// An iPhone 15 on iOS 27 codes its 1179x2556 panel as 1184x2576 and says
// nothing of the padding; cropped to the panel it shows 1178x2556, the
// panel's width rounded down to the 4:2:0 crop unit.
func TestCropSPS_Device(t *testing.T) {
	dev, _ := hex.DecodeString("276400334b04c51404a0143a6e04040404")
	s, err := h264.ParseSPS(dev)
	if err != nil || s.Width != 1184 || s.Height != 2576 {
		t.Fatalf("device SPS %+v, %v", s, err)
	}
	out, ok := h264.CropSPS(dev, 1179, 2556)
	if !ok {
		t.Fatal("not cropped")
	}
	c, err := h264.ParseSPS(out)
	if err != nil || c.Width != 1178 || c.Height != 2556 {
		t.Fatalf("cropped SPS %+v, %v", c, err)
	}
	s.Width, s.Height = c.Width, c.Height
	if c != s {
		t.Errorf("cropped SPS %+v, want %+v", c, s)
	}
	if again, ok := h264.CropSPS(out, 1179, 2556); ok || !bytes.Equal(again, out) {
		t.Error("an SPS that crops was cropped again")
	}
}

// head writes a 4:2:0 High SPS up to frame_cropping_flag: width x height
// in macroblocks.
func head(w *bits, widthMBs, heightMBs uint) {
	w.ue(0)  // sps id
	w.ue(1)  // 4:2:0
	w.ue(0)  // luma 8
	w.ue(0)  // chroma 8
	w.bit(0) // qpprime
	w.bit(0) // no scaling matrix
	w.ue(0)  // log2_max_frame_num_minus4
	w.ue(2)  // poc type 2
	w.ue(1)  // refs
	w.bit(0) // gaps
	w.ue(widthMBs - 1)
	w.ue(heightMBs - 1)
	w.bit(1) // frame_mbs_only
	w.bit(1) // direct_8x8
}

// tail writes VUI-like fields after the crop, which must come through bit
// for bit.
func tail(w *bits) {
	w.bit(1) // vui_parameters_present_flag
	w.bit(1) // aspect_ratio_info_present_flag
	w.ue(13)
	for _, v := range []uint{1, 0, 1, 1, 0, 0, 1} {
		w.bit(v)
	}
	w.ue(300)
}

// The rewrite equals the same SPS written with the crop: the fields
// before and after it unchanged, the crop rounded up to whole units.
func TestCropSPS_Rewrite(t *testing.T) {
	var src bits
	head(&src, 74, 161)
	src.bit(0) // no cropping
	tail(&src)
	var want bits
	head(&want, 74, 161)
	want.bit(1)
	want.ue(0)
	want.ue(3) // 1184-1179 = 5 columns: 3 units of 2
	want.ue(0)
	want.ue(10) // 20 lines: 10 units of 2
	tail(&want)
	got, ok := h264.CropSPS(src.sps(100), 1179, 2556)
	if !ok || !bytes.Equal(got, want.sps(100)) {
		t.Fatalf("CropSPS = %x %v, want %x", got, ok, want.sps(100))
	}
}

// Sizes that are not the encoder's padding leave the SPS alone.
func TestCropSPS_Refuses(t *testing.T) {
	var w bits
	head(&w, 74, 161)
	w.bit(0)
	sps := w.sps(100)
	for _, tc := range []struct {
		name string
		w, h int
	}{
		{"same size", 1184, 2576},
		{"larger picture", 1190, 2556},
		{"scaled stream", 1179 * 2, 2556 * 2},
		{"two macroblocks or more of padding", 1184 - 32, 2556},
		{"taller padding", 1179, 2576 - 32},
	} {
		if out, ok := h264.CropSPS(sps, tc.w, tc.h); ok || !bytes.Equal(out, sps) {
			t.Errorf("%s: cropped", tc.name)
		}
	}
	for _, bad := range [][]byte{{0x68, 1, 2, 3}, {0x67, 0x64, 0, 0x1f, 0x80}} {
		if out, ok := h264.CropSPS(bad, 1, 1); ok || !bytes.Equal(out, bad) {
			t.Errorf("%x: cropped", bad)
		}
	}
	// No stop bit: nothing to copy the tail up to.
	var n bits
	head(&n, 74, 161)
	n.bit(0)
	for n.n%8 != 0 {
		n.bit(0)
	}
	n.b = append(n.b, 0, 0)
	noStop := append([]byte{0x67, 100, 0, 0x1f}, n.b...)
	if _, ok := h264.CropSPS(noStop, 1179, 2556); ok {
		t.Error("an SPS without its stop bit was cropped")
	}
}

// The rewritten RBSP gets emulation-prevention bytes wherever it reads
// 00 00 then 00 to 03, and still parses.
func TestCropSPS_Escapes(t *testing.T) {
	var w bits
	head(&w, 74, 161)
	w.bit(0)
	w.bit(1) // vui present
	for i := 0; i < 40; i++ {
		w.bit(0) // a run of zeros the crop shifts across byte boundaries
	}
	w.bit(1)
	out, ok := h264.CropSPS(w.sps(100), 1179, 2556)
	if !ok {
		t.Fatal("not cropped")
	}
	if !bytes.Contains(out, []byte{0, 0, 3}) {
		t.Fatalf("no emulation prevention in %x", out)
	}
	for i := 4; i+2 < len(out); i++ {
		if out[i] == 0 && out[i+1] == 0 && out[i+2] < 3 {
			t.Fatalf("start-code emulation at %d in %x", i, out)
		}
	}
	if s, err := h264.ParseSPS(out); err != nil || s.Width != 1178 || s.Height != 2556 {
		t.Fatalf("escaped SPS %+v, %v", s, err)
	}
}
