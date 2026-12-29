package wire

import (
	"bytes"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
)

// U16: the header and the ended frame round-trip, and a header line
// consumes nothing after it.
func TestHeaderRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	h := Header{Forward: "f1", Device: "emulator-5554@node-a", Lease: "l1"}
	if err := WriteLine(&buf, h); err != nil {
		t.Fatal(err)
	}
	buf.WriteString("payload")
	got, err := ReadHeader(&buf)
	if err != nil || got != h {
		t.Fatalf("ReadHeader = %+v, %v", got, err)
	}
	if rest, _ := io.ReadAll(&buf); string(rest) != "payload" {
		t.Fatalf("the header read consumed %q", rest)
	}
}

func TestHeaderRefusals(t *testing.T) {
	for _, line := range []string{
		`{"device":"d","lease":"l"}`, `{"forward":"f","lease":"l"}`, `{"forward":"f","device":"d"}`, `not json`,
	} {
		if _, err := ReadHeader(strings.NewReader(line + "\n")); err == nil {
			t.Errorf("%s: accepted", line)
		}
	}
	if _, err := ReadHeader(strings.NewReader(`{"forward":"f"`)); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Errorf("a cut line: %v", err)
	}
	if _, err := ReadHeader(strings.NewReader("")); !errors.Is(err, io.EOF) {
		t.Errorf("nothing: %v", err)
	}
	if _, err := ReadHeader(strings.NewReader(strings.Repeat("x", MaxLine+1) + "\n")); err == nil || !strings.Contains(err.Error(), "longer") {
		t.Errorf("a long line: %v", err)
	}
	if err := WriteLine(io.Discard, func() {}); err == nil {
		t.Error("an unencodable value was written")
	}
}

// errReader fails after its bytes run out with err, and returns zero bytes
// once first, as a stream may.
type errReader struct {
	data []byte
	err  error
	zero bool
}

func (r *errReader) Read(p []byte) (int, error) {
	if !r.zero {
		r.zero = true
		return 0, nil
	}
	if len(r.data) == 0 {
		return 0, r.err
	}
	n := copy(p, r.data)
	r.data = r.data[n:]
	return n, nil
}

func TestByteReaderRetriesEmptyReads(t *testing.T) {
	r := &errReader{data: []byte(`{"forward":"f","device":"d","lease":"l"}` + "\n"), err: io.EOF}
	if h, err := ReadHeader(r); err != nil || h.Forward != "f" {
		t.Fatalf("%+v %v", h, err)
	}
}

// U16: both ends' sessions use one configuration and carry streams both
// ways, outer and inner.
func TestYamuxBothEnds(t *testing.T) {
	for _, c := range []*yamux.Config{Config(), innerConfig()} {
		if err := yamux.VerifyConfig(c); err != nil {
			t.Fatal(err)
		}
	}
	a, b := net.Pipe()
	client, err := Client(a)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server, err := Server(b)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	done := make(chan error, 1)
	go func() {
		st, err := server.Accept()
		if err != nil {
			done <- err
			return
		}
		h, err := ReadHeader(st)
		if err != nil {
			done <- err
			return
		}
		// The inner session over the forward's stream: the server end
		// is here the broker's, the engine opens the stream.
		inner, err := InnerServer(st)
		if err != nil {
			done <- err
			return
		}
		c, err := inner.Accept()
		if err != nil {
			done <- err
			return
		}
		got, _ := io.ReadAll(c)
		_, err = c.Write(append([]byte(h.Forward+":"), got...))
		_ = c.Close()
		done <- err
	}()
	st, err := client.Open()
	if err != nil {
		t.Fatal(err)
	}
	if err := WriteLine(st, Header{Forward: "f1", Device: "d", Lease: "l"}); err != nil {
		t.Fatal(err)
	}
	inner, err := InnerClient(st)
	if err != nil {
		t.Fatal(err)
	}
	c, err := inner.Open()
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Write([]byte("hello"))
	_ = c.Close() // a yamux Close is a half-close: the reply still arrives
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	got, _ := io.ReadAll(c)
	if string(got) != "f1:hello" {
		t.Fatalf("round trip %q", got)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// innerPair is a forward's inner session, both ends.
func innerPair(t *testing.T) (eng, brk *yamux.Session) {
	t.Helper()
	a, b := net.Pipe()
	eng, err := InnerClient(a)
	if err != nil {
		t.Fatal(err)
	}
	brk, err = InnerServer(b)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = eng.Close(); _ = brk.Close() })
	return eng, brk
}

// Inner streams: each connection's starts with an open line the broker's
// AcceptStream reads away; the last carries the end.
func TestInnerStreams(t *testing.T) {
	eng, brk := innerPair(t)
	st, err := OpenConn(eng)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = st.Write([]byte("payload")); _ = st.Close() }()
	in, ended, err := AcceptStream(brk)
	if err != nil || ended != "" {
		t.Fatal(ended, err)
	}
	got, _ := io.ReadAll(in)
	if string(got) != "payload" {
		t.Fatalf("payload %q", got)
	}
	go func() { _ = SendEnded(eng, EndedRemoved, time.Now().Add(time.Second)) }()
	if in, ended, err := AcceptStream(brk); in != nil || ended != EndedRemoved || err != nil {
		t.Fatal(in, ended, err)
	}
	// A refusal carries its code and message.
	want := Refusal{Code: "PEER_UNAVAILABLE", Message: "node-b cannot be dialed"}
	go func() { _ = SendRefused(eng, want, time.Now().Add(time.Second)) }()
	var refused *Refusal
	if in, ended, err := AcceptStream(brk); in != nil || ended != "" || !errors.As(err, &refused) || *refused != want {
		t.Fatal(in, ended, err)
	}
	// A stream whose first line is not JSON, or that ends before one.
	for _, first := range []string{"nope\n", "half"} {
		raw, err := eng.OpenStream()
		if err != nil {
			t.Fatal(err)
		}
		go func() { _, _ = raw.Write([]byte(first)); _ = raw.Close() }()
		if in, _, err := AcceptStream(brk); in != nil || err == nil {
			t.Fatalf("%q accepted", first)
		}
		if brk.IsClosed() {
			t.Fatalf("%q closed the session", first)
		}
	}
	_ = eng.Close()
	if _, err := OpenConn(eng); err == nil {
		t.Fatal("opened on a closed session")
	}
	if err := SendEnded(eng, EndedLease, time.Now().Add(time.Second)); err == nil {
		t.Fatal("ended on a closed session")
	}
	if _, _, err := AcceptStream(brk); err == nil {
		t.Fatal("accepted on a closed session")
	}
}

// A connection outlives the wait for its open line: idle for longer, it
// still carries bytes both ways.
func TestAcceptStream_OutlivesTheOpenLineWait(t *testing.T) {
	prev := openLineWait
	openLineWait = 100 * time.Millisecond
	t.Cleanup(func() { openLineWait = prev })
	eng, brk := innerPair(t)
	st, err := OpenConn(eng)
	if err != nil {
		t.Fatal(err)
	}
	in, _, err := AcceptStream(brk)
	if err != nil {
		t.Fatal(err)
	}
	if err := Accept(in); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		from io.Writer
		to   io.Reader
	}{{st, in}, {in, st}} {
		go func() {
			time.Sleep(2 * openLineWait)
			_, _ = c.from.Write([]byte("later"))
		}()
		got := make([]byte, 5)
		if _, err := io.ReadFull(c.to, got); err != nil || string(got) != "later" {
			t.Fatalf("after the open line's wait: %q %v", got, err)
		}
	}
}

// The ended frame of a refused connect carries the refusal, and is an end
// first: a reader that looks at the reason alone drops the forward.
func TestSendEndedBy(t *testing.T) {
	eng, brk := innerPair(t)
	go func() {
		_ = SendEndedBy(eng, EndedRemoved, Refusal{Code: "FORBIDDEN", Message: "no"}, time.Now().Add(5*time.Second))
	}()
	st, ended, err := AcceptStream(brk)
	var r *Refusal
	if st != nil || ended != EndedRemoved || !errors.As(err, &r) || r.Message != "no" {
		t.Fatalf("%v %q %v", st, ended, err)
	}
}

// SendEnded returns only once the other end has taken the frame, so a
// caller that closes the session next does not lose it, and at its
// deadline when nobody reads.
func TestSendEnded_WaitsForItsReader(t *testing.T) {
	eng, brk := innerPair(t)
	sent := make(chan error, 1)
	go func() { sent <- SendEnded(eng, EndedLease, time.Now().Add(10*time.Second)) }()
	select {
	case err := <-sent:
		t.Fatalf("returned before the frame was read (%v)", err)
	case <-time.After(100 * time.Millisecond):
	}
	if in, ended, err := AcceptStream(brk); in != nil || ended != EndedLease || err != nil {
		t.Fatal(in, ended, err)
	}
	if err := <-sent; err != nil {
		t.Fatalf("the frame was read: %v", err)
	}
	start := time.Now()
	if err := SendEnded(eng, EndedLease, start.Add(50*time.Millisecond)); err == nil {
		t.Fatal("nobody read the frame, and SendEnded said it was")
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("held for %v past its 50 ms deadline", took)
	}
}
