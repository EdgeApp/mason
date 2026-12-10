package h264

// CropSPS returns an SPS NAL unit that shows only the top-left width ×
// height of its pictures, for an encoder that pads its frames to whole
// macroblocks without saying so: frame_cropping_flag 0 and a coded size
// less than two macroblocks larger than the picture (an iPhone 15 codes
// its 2556 lines as 161 macroblock rows, 20 lines more). The crop is rounded to the
// SPS's crop units so the picture shown is at most width × height. An SPS
// that already crops, one whose coded size is smaller than width × height
// or larger by two macroblocks or more, and one that does not parse are
// returned as they are, with false.
func CropSPS(nalu []byte, width, height int) ([]byte, bool) {
	_, l, err := parseSPS(nalu)
	if err != nil || l.cropped {
		return nalu, false
	}
	dx, dy := l.codedWidth-width, l.codedHeight-height
	if dx < 0 || dy < 0 || dx >= 2*16 || dy >= 2*l.mbHeight || dx+dy == 0 {
		return nalu, false
	}
	right, bottom := (dx+l.cropX-1)/l.cropX, (dy+l.cropY-1)/l.cropY
	end := lastOne(l.rbsp) // the rbsp_stop_one_bit
	if end < l.afterCrop {
		return nalu, false
	}
	w := &bitWriter{}
	w.copy(l.rbsp, 0, l.cropFlagPos)
	w.bit(1)
	w.ue(0)
	w.ue(uint32(right))
	w.ue(0)
	w.ue(uint32(bottom))
	w.copy(l.rbsp, l.afterCrop, end+1)
	out := append([]byte(nil), nalu[:4]...)
	return append(out, escape(w.bytes())...), true
}

// lastOne is the bit offset of the last 1 bit in b, or -1.
func lastOne(b []byte) int {
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] == 0 {
			continue
		}
		for j := 0; j < 8; j++ {
			if b[i]>>j&1 == 1 {
				return i*8 + 7 - j
			}
		}
	}
	return -1
}

// bitWriter writes bits MSB first.
type bitWriter struct {
	b []byte
	n int // bits written
}

func (w *bitWriter) bit(v uint32) {
	if w.n%8 == 0 {
		w.b = append(w.b, 0)
	}
	if v&1 == 1 {
		w.b[w.n/8] |= 0x80 >> (w.n % 8)
	}
	w.n++
}

// ue writes an unsigned Exp-Golomb value.
func (w *bitWriter) ue(v uint32) {
	x := uint64(v) + 1
	bits := 0
	for t := x; t > 1; t >>= 1 {
		bits++
	}
	for i := 0; i < bits; i++ {
		w.bit(0)
	}
	for i := bits; i >= 0; i-- {
		w.bit(uint32(x >> i))
	}
}

// copy writes bits [from, to) of b.
func (w *bitWriter) copy(b []byte, from, to int) {
	for i := from; i < to; i++ {
		w.bit(uint32(b[i/8] >> (7 - i%8)))
	}
}

func (w *bitWriter) bytes() []byte { return w.b }

// escape adds emulation-prevention bytes: 00 00 followed by 00 to 03
// becomes 00 00 03 then that byte.
func escape(b []byte) []byte {
	out := make([]byte, 0, len(b)+len(b)/64+1)
	zeros := 0
	for _, c := range b {
		if zeros >= 2 && c <= 3 {
			out = append(out, 3)
			zeros = 0
		}
		out = append(out, c)
		if c == 0 {
			zeros++
		} else {
			zeros = 0
		}
	}
	return out
}
