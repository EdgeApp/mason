package wda

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"strconv"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	ioshttp "github.com/danielpaulus/go-ios/ios/http"
)

// Resolve services on every launch. go-ios NewWithAddrPort owns an unbounded
// dial and handshake, so keep the socket here for cancellation and deadlines.
func attachInstalledTunnel(ctx context.Context, d *goios.DeviceEntry, t goIOSTunnel) error {
	ip := net.ParseIP(t.Address)
	if t.Udid != d.Properties.SerialNumber || ip == nil || ip.To4() != nil || t.RsdPort < 1 || t.RsdPort > 65535 || (t.UserspaceTUN && (t.UserspaceTUNPort < 1 || t.UserspaceTUNPort > 65535)) {
		return fmt.Errorf("invalid or mismatched go-ios tunnel metadata")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	address := net.JoinHostPort(t.Address, strconv.Itoa(t.RsdPort))
	if t.UserspaceTUN {
		address = net.JoinHostPort("127.0.0.1", strconv.Itoa(t.UserspaceTUNPort))
	}
	conn, err := new(net.Dialer).DialContext(ctx, "tcp", address)
	if err != nil {
		return fmt.Errorf("RSD dial: %w", err)
	}
	defer func() { _ = conn.Close() }()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if t.UserspaceTUN {
		// go-ios ConnectTUNDevice prefixes the target IPv6 address and LE port.
		header := binary.LittleEndian.AppendUint32(ip.To16(), uint32(t.RsdPort))
		if _, err = conn.Write(header); err != nil {
			return fmt.Errorf("RSD destination: %w", err)
		}
	}
	h, err := ioshttp.NewHttpConnection(conn)
	if err != nil {
		return fmt.Errorf("RSD HTTP: %w", err)
	}
	x, err := goios.CreateXpcConnection(h)
	if err != nil {
		return fmt.Errorf("RSD XPC: %w", err)
	}
	m, err := x.ReceiveOnClientServerStream()
	if err != nil {
		return fmt.Errorf("RSD handshake: %w", err)
	}
	return applyInstalledServices(d, t, m)
}

func applyInstalledServices(d *goios.DeviceEntry, t goIOSTunnel, m map[string]interface{}) error {
	props, _ := m["Properties"].(map[string]interface{})
	services, _ := m["Services"].(map[string]interface{})
	if m["MessageType"] != "Handshake" || props["UniqueDeviceID"] != t.Udid || len(services) == 0 {
		return fmt.Errorf("invalid or mismatched RSD handshake")
	}
	ports := make(map[string]goios.RsdServiceEntry, len(services))
	for name, entry := range services {
		item, _ := entry.(map[string]interface{})
		raw, _ := item["Port"].(string)
		port, err := strconv.ParseUint(raw, 10, 16)
		if err != nil || port == 0 {
			return fmt.Errorf("invalid RSD port for %s", name)
		}
		ports[name] = goios.RsdServiceEntry{Port: uint32(port)}
	}
	d.Address, d.UserspaceTUN, d.UserspaceTUNPort = t.Address, t.UserspaceTUN, t.UserspaceTUNPort
	d.Rsd = goios.RsdHandshakeResponse{Udid: t.Udid, Services: ports}
	return nil
}
