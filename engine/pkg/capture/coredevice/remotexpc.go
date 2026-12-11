package coredevice

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	"github.com/danielpaulus/go-ios/ios/xpc"
	"golang.org/x/net/http2"
)

// RemoteXPC runs over HTTP/2 without TLS or header content: stream 1
// carries the client's messages and stream 3 the server's. go-ios has the
// XPC dictionary codec this file uses, but its HTTP/2 setup waits for a
// reply to each opening message, and iOS 27's service directory resets
// stream 3 instead of replying. This transport sends the opening sequence
// Xcode sends, without waiting, and reads every frame on one goroutine.

const (
	xpcWrapperMagic = 0x29b00b92

	streamClientServer = 1
	streamServerClient = 3

	flagAlwaysSet     = 0x00000001
	flagData          = 0x00000100
	flagWantingReply  = 0x00010000
	flagInitHandshake = 0x00400000

	// xpcHeaderLen is the wrapper before a body: magic, flags, body length
	// and message id.
	xpcHeaderLen = 24
)

// errClosed is a read on a connection that has ended.
var errClosed = errors.New("RemoteXPC connection closed")

// xpcMessage is one RemoteXPC message: its wrapper flags, id and body
// (nil for an empty message).
type xpcMessage struct {
	Stream uint32
	Flags  uint32
	ID     uint64
	Body   map[string]any
}

// xpcConn is a RemoteXPC connection to one device service.
type xpcConn struct {
	conn   net.Conn
	framer *http2.Framer

	wmu       sync.Mutex
	opened    map[uint32]bool
	nextID    uint64
	msgs      chan xpcMessage
	done      chan struct{}
	closeOnce sync.Once
	errMu     sync.Mutex
	err       error
}

// newXPCConn speaks RemoteXPC's opening sequence on conn and starts
// reading. The service's first message, if it sends one (the service
// directory does), is the first readMessage returns.
func newXPCConn(conn net.Conn) (*xpcConn, error) {
	c := &xpcConn{
		conn:   conn,
		framer: http2.NewFramer(conn, conn),
		opened: map[uint32]bool{},
		nextID: 1,
		msgs:   make(chan xpcMessage, 64),
		done:   make(chan struct{}),
	}
	c.framer.SetMaxReadFrameSize(1 << 24)
	if err := c.open(); err != nil {
		_ = conn.Close()
		return nil, err
	}
	go c.readLoop()
	return c, nil
}

func (c *xpcConn) open() error {
	if _, err := c.conn.Write([]byte(http2.ClientPreface)); err != nil {
		return fmt.Errorf("RemoteXPC preface: %w", err)
	}
	if err := c.framer.WriteSettings(
		http2.Setting{ID: http2.SettingMaxConcurrentStreams, Val: 100},
		http2.Setting{ID: http2.SettingInitialWindowSize, Val: 1 << 24},
	); err != nil {
		return fmt.Errorf("RemoteXPC settings: %w", err)
	}
	if err := c.framer.WriteWindowUpdate(0, (1<<24)-(1<<16)+1); err != nil {
		return fmt.Errorf("RemoteXPC window: %w", err)
	}
	steps := []struct {
		stream uint32
		flags  uint32
		body   map[string]any
	}{
		{streamClientServer, flagAlwaysSet, map[string]any{}},
		{streamServerClient, 0, nil}, // headers only
		{streamClientServer, flagAlwaysSet | 0x200, nil},
		{streamServerClient, flagAlwaysSet | flagInitHandshake, nil},
	}
	for i, s := range steps {
		if s.flags == 0 {
			if err := c.headers(s.stream); err != nil {
				return fmt.Errorf("RemoteXPC opening step %d: %w", i+1, err)
			}
			continue
		}
		if err := c.write(s.stream, s.flags, 0, s.body); err != nil {
			return fmt.Errorf("RemoteXPC opening step %d: %w", i+1, err)
		}
	}
	return nil
}

func (c *xpcConn) headers(stream uint32) error {
	if c.opened[stream] {
		return nil
	}
	c.opened[stream] = true
	return c.framer.WriteHeaders(http2.HeadersFrameParam{StreamID: stream, EndHeaders: true})
}

// write sends one message on stream. Callers hold no lock.
func (c *xpcConn) write(stream, flags uint32, id uint64, body map[string]any) error {
	var buf bytes.Buffer
	if err := xpc.EncodeMessage(&buf, xpc.Message{Flags: flags, Body: body, Id: id}); err != nil {
		return err
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if err := c.headers(stream); err != nil {
		return err
	}
	return c.framer.WriteData(stream, false, buf.Bytes())
}

// send sends body as a request that wants a reply and returns its id.
func (c *xpcConn) send(body map[string]any) (uint64, error) {
	c.wmu.Lock()
	id := c.nextID
	c.nextID += 2
	c.wmu.Unlock()
	return id, c.write(streamClientServer, flagAlwaysSet|flagData|flagWantingReply, id, body)
}

// readMessage returns the next message with a body, or the error that
// ended the connection. A zero timeout waits for ever.
func (c *xpcConn) readMessage(timeout time.Duration) (xpcMessage, error) {
	var after <-chan time.Time
	if timeout > 0 {
		t := time.NewTimer(timeout)
		defer t.Stop()
		after = t.C
	}
	for {
		select {
		case m, ok := <-c.msgs:
			if !ok {
				return xpcMessage{}, c.closeErr()
			}
			if m.Body == nil {
				continue
			}
			return m, nil
		case <-after:
			return xpcMessage{}, fmt.Errorf("no RemoteXPC message within %v", timeout)
		}
	}
}

func (c *xpcConn) closeErr() error {
	c.errMu.Lock()
	defer c.errMu.Unlock()
	if c.err != nil {
		return c.err
	}
	return errClosed
}

func (c *xpcConn) readLoop() {
	bufs := map[uint32]*bytes.Buffer{}
	defer close(c.msgs)
	for {
		f, err := c.framer.ReadFrame()
		if err != nil {
			c.fail(err)
			return
		}
		switch f := f.(type) {
		case *http2.SettingsFrame:
			if !f.IsAck() {
				c.wmu.Lock()
				err := c.framer.WriteSettingsAck()
				c.wmu.Unlock()
				if err != nil {
					c.fail(err)
					return
				}
			}
		case *http2.GoAwayFrame:
			c.fail(fmt.Errorf("RemoteXPC: the device ended the connection (GOAWAY %v)", f.ErrCode))
			return
		case *http2.DataFrame:
			b := bufs[f.StreamID]
			if b == nil {
				b = &bytes.Buffer{}
				bufs[f.StreamID] = b
			}
			b.Write(f.Data())
			for {
				m, ok, err := takeMessage(b)
				if err != nil {
					c.fail(err)
					return
				}
				if !ok {
					break
				}
				m.Stream = f.StreamID
				select {
				case c.msgs <- m:
				case <-c.done:
					return
				}
			}
		}
		// RST_STREAM, PING, WINDOW_UPDATE and HEADERS need nothing: the
		// device resets stream 3 after the opening sequence.
	}
}

// takeMessage removes one whole message from b, if b holds one.
func takeMessage(b *bytes.Buffer) (xpcMessage, bool, error) {
	data := b.Bytes()
	if len(data) < xpcHeaderLen {
		return xpcMessage{}, false, nil
	}
	if binary.LittleEndian.Uint32(data) != xpcWrapperMagic {
		return xpcMessage{}, false, fmt.Errorf("RemoteXPC: bad message magic %#x", binary.LittleEndian.Uint32(data))
	}
	flags := binary.LittleEndian.Uint32(data[4:])
	bodyLen := binary.LittleEndian.Uint64(data[8:])
	id := binary.LittleEndian.Uint64(data[16:])
	if bodyLen > 64<<20 {
		return xpcMessage{}, false, fmt.Errorf("RemoteXPC: message body of %d bytes", bodyLen)
	}
	total := xpcHeaderLen + int(bodyLen)
	if len(data) < total {
		return xpcMessage{}, false, nil
	}
	raw := make([]byte, total)
	copy(raw, data[:total])
	b.Next(total)
	m := xpcMessage{Flags: flags, ID: id}
	if bodyLen > 0 {
		dec, err := xpc.DecodeMessage(bytes.NewReader(raw))
		if err != nil {
			return xpcMessage{}, false, fmt.Errorf("RemoteXPC: %w", err)
		}
		m.Body = dec.Body
	}
	return m, true, nil
}

func (c *xpcConn) fail(err error) {
	if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
		err = errClosed
	}
	c.errMu.Lock()
	if c.err == nil {
		c.err = err
	}
	c.errMu.Unlock()
}

// Close ends the connection.
func (c *xpcConn) Close() error {
	var err error
	c.closeOnce.Do(func() {
		close(c.done)
		err = c.conn.Close()
	})
	return err
}
