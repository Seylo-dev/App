package netwatch

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"sync/atomic"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
	"golang.org/x/net/ipv6"
)

// Ping errors. A Pinger wraps them with the cause.
var (
	// ErrLost: no echo reply came in time, or the request could not be
	// sent (no route).
	ErrLost = errors.New("no answer")
	// ErrUnavailable: no ICMP socket could be opened.
	ErrUnavailable = errors.New("ICMP is not available")
)

// Pinger sends one ICMP echo request to addr and waits up to timeout for
// the reply. It returns the round trip, or an error wrapping ErrLost or
// ErrUnavailable, or ctx's error.
type Pinger interface {
	Ping(ctx context.Context, addr netip.Addr, timeout time.Duration) (time.Duration, error)
}

// ICMPPinger pings with a privileged raw socket ("ip4:icmp",
// "ip6:ipv6-icmp"), and falls back to an unprivileged ICMP datagram socket
// ("udp4", "udp6"; Linux needs net.ipv4.ping_group_range to include the
// group) when that is refused. Each Ping opens its own socket, so pings
// run at the same time. The zero value is ready.
type ICMPPinger struct {
	// noRaw remembers that raw sockets were refused.
	noRaw atomic.Bool
	seq   atomic.Uint32
}

var _ Pinger = (*ICMPPinger)(nil)

func (p *ICMPPinger) listen(v6 bool) (*icmp.PacketConn, bool, error) {
	raw, dgram, address := "ip4:icmp", "udp4", "0.0.0.0"
	if v6 {
		raw, dgram, address = "ip6:ipv6-icmp", "udp6", "::"
	}
	if !p.noRaw.Load() {
		c, err := icmp.ListenPacket(raw, address)
		if err == nil {
			return c, true, nil
		}
		if errors.Is(err, os.ErrPermission) {
			p.noRaw.Store(true)
		}
	}
	c, err := icmp.ListenPacket(dgram, address)
	if err != nil {
		return nil, false, fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	return c, false, nil
}

// Ping implements Pinger.
func (p *ICMPPinger) Ping(ctx context.Context, addr netip.Addr, timeout time.Duration) (time.Duration, error) {
	addr = addr.Unmap()
	v6 := addr.Is6()
	c, raw, err := p.listen(v6)
	if err != nil {
		return 0, err
	}
	defer c.Close()

	payload := make([]byte, 16)
	_, _ = rand.Read(payload)
	id := int(payload[0])<<8 | int(payload[1])
	seq := int(p.seq.Add(1) & 0xffff)
	var typ icmp.Type = ipv4.ICMPTypeEcho
	proto := 1
	if v6 {
		typ, proto = ipv6.ICMPTypeEchoRequest, 58
	}
	msg := icmp.Message{Type: typ, Body: &icmp.Echo{ID: id, Seq: seq, Data: payload}}
	wire, err := msg.Marshal(nil)
	if err != nil {
		return 0, err
	}
	var dst net.Addr = &net.UDPAddr{IP: addr.AsSlice()}
	if raw {
		dst = &net.IPAddr{IP: addr.AsSlice()}
	}

	deadline := time.Now().Add(timeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	if err := c.SetDeadline(deadline); err != nil {
		return 0, err
	}
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Now()) })
	defer stop()

	start := time.Now()
	if _, err := c.WriteTo(wire, dst); err != nil {
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		return 0, fmt.Errorf("%w: %v", ErrLost, sendCause(err))
	}
	buf := make([]byte, 1500)
	for {
		n, peer, err := c.ReadFrom(buf)
		if err != nil {
			if ctx.Err() != nil {
				return 0, ctx.Err()
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				return 0, ErrLost
			}
			return 0, fmt.Errorf("%w: %v", ErrLost, err)
		}
		rtt := time.Since(start)
		if !samePeer(peer, addr) {
			continue
		}
		m, err := icmp.ParseMessage(proto, buf[:n])
		if err != nil || (m.Type != ipv4.ICMPTypeEchoReply && m.Type != ipv6.ICMPTypeEchoReply) {
			continue
		}
		echo, ok := m.Body.(*icmp.Echo)
		// A datagram socket's kernel replaces the id with the socket's port
		// (Linux); the sequence and the payload still match.
		if !ok || echo.Seq != seq || (raw && echo.ID != id) || !bytes.Equal(echo.Data, payload) {
			continue
		}
		return rtt, nil
	}
}

func samePeer(peer net.Addr, want netip.Addr) bool {
	var ip net.IP
	switch a := peer.(type) {
	case *net.IPAddr:
		ip = a.IP
	case *net.UDPAddr:
		ip = a.IP
	default:
		return false
	}
	got, ok := netip.AddrFromSlice(ip)
	return ok && got.Unmap() == want
}

// sendCause is the system's reason a request could not be sent ("network
// is unreachable"), without the socket details.
func sendCause(err error) error {
	var se *os.SyscallError
	if errors.As(err, &se) {
		return se.Err
	}
	return err
}
