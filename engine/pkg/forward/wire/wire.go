// Package wire is what both ends of a port forward agree on: the broker
// on the agent's machine (mason forward) and the engines that carry the
// forward (the master's, and the one that owns the leased device).
//
// One WebSocket per broker carries an outer yamux session. Each forward
// is one outer stream, which opens with a Header line. Inside it the
// owning engine (the yamux client) and the broker run an inner yamux
// session: one inner stream per TCP connection, opened by the end that
// listens for it (the engine for a forward toward the agent, the broker for
// one toward the device), and a last one, the engine's, that says the
// forward ended. The bytes of a connection are never
// parsed or logged.
package wire

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/hashicorp/yamux"
)

// MaxLine is the longest header or open line either end reads.
const MaxLine = 4096

// Header is the first line of a forward's outer stream, from the broker:
// which forward the stream carries, on which device and lease.
type Header struct {
	Forward string `json:"forward"`
	Device  string `json:"device"`
	Lease   string `json:"lease"`
}

// Check refuses a header that leaves a field empty.
func (h Header) Check() error {
	switch {
	case strings.TrimSpace(h.Forward) == "":
		return errors.New("forward header: forward is empty")
	case strings.TrimSpace(h.Device) == "":
		return errors.New("forward header: device is empty")
	case strings.TrimSpace(h.Lease) == "":
		return errors.New("forward header: lease is empty")
	}
	return nil
}

// Ended reasons: the forward's lease ended (released, expired, removed,
// its device stopped), or the forward itself was deleted. The engine sends
// one as {"ended":"lease-ended"}, the only line of the forward's last inner
// stream (SendEnded), so it never breaks into the inner session's framing.
const (
	EndedLease   = "lease-ended"
	EndedRemoved = "removed"
)

// EndedWriteDeadline bounds the write of a session's last frame: a broker or link
// that stops reading never holds the close up for longer.
const EndedWriteDeadline = time.Second

// WriteLine writes v as one JSON line.
func WriteLine(w io.Writer, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = w.Write(append(data, '\n'))
	return err
}

// readLine reads one line of at most MaxLine bytes, without the newline.
// It reads byte by byte, so nothing after the line is consumed.
func readLine(br *byteReader) ([]byte, error) {
	var line []byte
	for {
		b, err := br.ReadByte()
		if err != nil {
			if errors.Is(err, io.EOF) && len(line) > 0 {
				return nil, io.ErrUnexpectedEOF
			}
			return nil, err
		}
		if b == '\n' {
			return line, nil
		}
		if len(line) == MaxLine {
			return nil, fmt.Errorf("forward line is longer than %d bytes", MaxLine)
		}
		line = append(line, b)
	}
}

// byteReader reads one byte at a time from r, consuming nothing more.
type byteReader struct {
	r   io.Reader
	one [1]byte
}

func (b *byteReader) ReadByte() (byte, error) {
	for {
		n, err := b.r.Read(b.one[:])
		if n == 1 {
			return b.one[0], nil
		}
		if err != nil {
			return 0, err
		}
	}
}

// ReadHeader reads a stream's Header line and checks it. It consumes the
// line and nothing after it.
func ReadHeader(r io.Reader) (Header, error) {
	line, err := readLine(&byteReader{r: r})
	if err != nil {
		return Header{}, err
	}
	var h Header
	if err := json.Unmarshal(line, &h); err != nil {
		return Header{}, fmt.Errorf("forward header: %w", err)
	}
	return h, h.Check()
}

// Refusal is why one end would not carry a stream: the engine's of a
// forward whose connect was refused for now (its node is not linked, say),
// or either end's of a connection it could not make: the broker's to its
// local port, the engine's to the forward's target on the device. It is
// an error, {"refused":{"code":…,"message":…}} on the wire.
type Refusal struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (r *Refusal) Error() string { return r.Message + " (" + r.Code + ")" }

// Inner streams. Each starts with one JSON line, its open line. {} is a
// connection made to the forward's listener, and comes from the end that
// has it: the owning engine on a forward toward the agent, the broker on
// one toward the device. The other end connects it (the broker to its local
// port, the engine to the target on the device) and answers with a line of
// its own, {} once connected or a Refusal, before the connection's bytes;
// the opener's bytes do not wait for it. A line with ended or refused comes
// from the engine only, on the session's last stream, after which the
// engine closes it: the forward is over, or was refused for now. Either end
// reads the line with AcceptStream.

// open is the first line of an inner stream, and of the answer to one.
type open struct {
	Ended   string   `json:"ended,omitempty"`
	Refused *Refusal `json:"refused,omitempty"`
}

// openLineWait bounds the wait for a stream's open line once the stream
// has arrived.
var openLineWait = 10 * time.Second

// Conn is the opener's end of one connection's stream. Its first Read takes
// the other end's answer, and fails with its *Refusal when that end could
// not connect.
type Conn struct {
	*yamux.Stream
	answered bool
}

func (c *Conn) Read(p []byte) (int, error) {
	if !c.answered {
		line, err := readLine(&byteReader{r: c.Stream})
		if err != nil {
			return 0, err
		}
		var o open
		if err := json.Unmarshal(line, &o); err != nil {
			return 0, fmt.Errorf("forward connection: %w", err)
		}
		if o.Refused != nil {
			return 0, o.Refused
		}
		c.answered = true
	}
	return c.Stream.Read(p)
}

// OpenConn opens the inner stream for one connection.
func OpenConn(sess *yamux.Session) (*Conn, error) {
	st, err := sess.OpenStream()
	if err != nil {
		return nil, err
	}
	if err := WriteLine(st, open{}); err != nil {
		_ = st.Close()
		return nil, err
	}
	return &Conn{Stream: st}, nil
}

// Accept answers a connection's stream: this end has connected it.
func Accept(st *yamux.Stream) error { return WriteLine(st, open{}) }

// Refuse answers a connection's stream with why this end could not connect
// it, and closes it: the opener then ends its connection both ways.
func Refuse(st *yamux.Stream, r Refusal) {
	_ = WriteLine(st, open{Refused: &r})
	_ = st.Close()
}

// SendEnded sends the ended frame with reason on a stream of its own, and
// waits until the other end has taken it (AcceptStream closes the stream),
// at most until deadline. A caller that closes sess next would otherwise
// lose the frame: a closing yamux session's AcceptStream may report the
// close before a stream that had already arrived.
func SendEnded(sess *yamux.Session, reason string, deadline time.Time) error {
	return sendLast(sess, open{Ended: reason}, deadline)
}

// SendEndedBy is SendEnded for a forward whose connect was refused for good:
// the frame carries the refusal too, which AcceptStream answers beside the
// reason.
func SendEndedBy(sess *yamux.Session, reason string, r Refusal, deadline time.Time) error {
	return sendLast(sess, open{Ended: reason, Refused: &r}, deadline)
}

// SendRefused is SendEnded for a forward that was refused for now: the
// broker keeps the forward, with the reason, and opens its stream again
// later.
func SendRefused(sess *yamux.Session, r Refusal, deadline time.Time) error {
	return sendLast(sess, open{Refused: &r}, deadline)
}

func sendLast(sess *yamux.Session, o open, deadline time.Time) error {
	st, err := sess.OpenStream()
	if err != nil {
		return err
	}
	_ = st.SetDeadline(deadline)
	if err := WriteLine(st, o); err != nil {
		_ = st.Close()
		return err
	}
	_ = st.Close() // a half-close: the other end's close still arrives
	_, err = io.Copy(io.Discard, st)
	return err
}

// AcceptStream accepts the next inner stream: a connection's (ended ""),
// or the forward's end (the stream is closed, ended its reason, err the
// *Refusal behind it, if any), or, as a *Refusal alone, why the forward was
// refused for now. Any other error is of the
// one stream (it closed before its open line, or the line is none) unless
// sess.IsClosed.
func AcceptStream(sess *yamux.Session) (st *yamux.Stream, ended string, err error) {
	st, err = sess.AcceptStream()
	if err != nil {
		return nil, "", err
	}
	_ = st.SetReadDeadline(time.Now().Add(openLineWait))
	line, err := readLine(&byteReader{r: st})
	if err != nil {
		_ = st.Close()
		return nil, "", err
	}
	_ = st.SetReadDeadline(time.Time{})
	var o open
	err = json.Unmarshal(line, &o)
	switch {
	case err != nil:
		err = fmt.Errorf("forward stream: %w", err)
	case o.Refused != nil:
		err = o.Refused
	case o.Ended == "":
		return st, "", nil
	}
	_ = st.Close()
	return nil, o.Ended, err
}

// streamWindow is how much of one stream may be in flight, or wait for a
// slow reader. A connection crosses two nested sessions, each moving at
// most a window per round trip, so yamux's own 256 KiB would hold a bundle
// at 20 ms from the master to a few MB/s. A window fills only while its
// reader is slower than its sender.
const streamWindow = 4 << 20

// peerWait is how long the other end may take to answer a ping or a new
// stream. Both queue behind the data already sent: up to 4 MiB in the
// socket, over half a minute at 1 Mbit/s, and a session that gave up
// sooner would drop every forward on it.
const peerWait = time.Minute

// Config is the yamux configuration both ends of an outer session use.
// Keepalives find a dead peer within about a minute and a half; yamux logs
// nothing, since the engine logs what it decides itself.
func Config() *yamux.Config {
	c := yamux.DefaultConfig()
	c.AcceptBacklog = 256
	c.EnableKeepAlive = true
	c.KeepAliveInterval = 30 * time.Second
	c.ConnectionWriteTimeout = peerWait
	c.StreamOpenTimeout = peerWait
	c.StreamCloseTimeout = 5 * time.Minute
	c.MaxStreamWindowSize = streamWindow
	c.LogOutput = io.Discard
	return c
}

// innerConfig is Config for a forward's inner session, whose streams are
// connections: closing one is a half-close, which may precede hours of
// answer, so no timer resets it. Pipe bounds one left idle instead.
func innerConfig() *yamux.Config {
	c := Config()
	c.StreamCloseTimeout = 0
	return c
}

// Client is the yamux client of an outer session over conn: the broker.
func Client(conn io.ReadWriteCloser) (*yamux.Session, error) {
	return yamux.Client(conn, Config())
}

// Server is the yamux server of an outer session: the master's engine.
func Server(conn io.ReadWriteCloser) (*yamux.Session, error) {
	return yamux.Server(conn, Config())
}

// InnerClient is the yamux client of a forward's inner session over its
// stream: the owning engine.
func InnerClient(conn io.ReadWriteCloser) (*yamux.Session, error) {
	return yamux.Client(conn, innerConfig())
}

// InnerServer is the yamux server of a forward's inner session: the
// broker.
func InnerServer(conn io.ReadWriteCloser) (*yamux.Session, error) {
	return yamux.Server(conn, innerConfig())
}
