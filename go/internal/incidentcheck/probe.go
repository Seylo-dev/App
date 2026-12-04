package incidentcheck

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/netwatch"
	"github.com/seylo-dev/app/go/internal/rpc"
)

// Limits of ProbeHost.
const (
	DefaultPings   = 3
	MaxPings       = 5
	MaxPorts       = 4
	ConnectTimeout = 3 * time.Second
	ProbeDeadline  = 15 * time.Second
	// pingPause is the pause between two pings.
	pingPause = 200 * time.Millisecond
)

// TCP probe results.
const (
	TCPOpen    = "open"
	TCPRefused = "refused"
	TCPTimeout = "timeout"
	TCPError   = "error"
)

// probeAddress checks ProbeHostRequest.address: an IP literal of another
// machine.
func probeAddress(s string) (netip.Addr, error) {
	addr, err := netip.ParseAddr(strings.TrimSpace(s))
	switch {
	case err != nil:
		return netip.Addr{}, errors.New("address must be an IP address; host names are not looked up")
	case addr.Zone() != "":
		return netip.Addr{}, errors.New("address must not carry a zone")
	}
	addr = addr.Unmap()
	switch {
	case addr.IsUnspecified():
		return netip.Addr{}, errors.New("address is unspecified")
	case addr.IsMulticast() || addr == netip.AddrFrom4([4]byte{255, 255, 255, 255}):
		return netip.Addr{}, errors.New("address is multicast or broadcast")
	case addr.IsLoopback():
		return netip.Addr{}, errors.New("address is this node's loopback")
	}
	return addr, nil
}

// Probe checks another machine from this node (ProbeHost): pings, TCP
// connects at the same time, then the neighbor table when the address is
// on a local subnet. Everything ends within ProbeDeadline.
func (c *Checker) Probe(ctx context.Context, req *agentv1.ProbeHostRequest) (*agentv1.ProbeHostResponse, error) {
	invalid := func(msg string) error {
		return rpc.NewError(agentv1.StatusCode_STATUS_CODE_INVALID_ARGUMENT, msg)
	}
	addr, err := probeAddress(req.GetAddress())
	if err != nil {
		return nil, invalid(err.Error())
	}
	count := int(req.GetPingCount())
	if count == 0 {
		count = DefaultPings
	}
	if count > MaxPings {
		return nil, invalid(fmt.Sprintf("ping_count must be at most %d", MaxPings))
	}
	if len(req.GetTcpPorts()) > MaxPorts {
		return nil, invalid(fmt.Sprintf("at most %d tcp_ports", MaxPorts))
	}
	for _, p := range req.GetTcpPorts() {
		if p < 1 || p > 65535 {
			return nil, invalid(fmt.Sprintf("tcp port %d is not between 1 and 65535", p))
		}
	}
	ctx, cancel := context.WithTimeout(ctx, ProbeDeadline)
	defer cancel()

	res := &agentv1.ProbeHostResponse{SameSubnet: c.sameSubnet(addr)}
	res.Tcp = make([]*agentv1.TcpPortProbe, len(req.GetTcpPorts()))
	var wg sync.WaitGroup
	for i, p := range req.GetTcpPorts() {
		wg.Go(func() { res.Tcp[i] = c.connect(ctx, addr, uint16(p)) })
	}
	c.ping(ctx, addr, count, res)
	wg.Wait()
	if res.SameSubnet && c.has("ip") {
		res.NeighborState = c.neighbor(ctx, addr)
	}
	return res, nil
}

func (c *Checker) pinger() netwatch.Pinger {
	if c.Pinger != nil {
		return c.Pinger
	}
	return defaultPinger
}

var defaultPinger = &netwatch.ICMPPinger{}

// ping sends count echo requests one after another and fills the ping
// fields of res.
func (c *Checker) ping(ctx context.Context, addr netip.Addr, count int, res *agentv1.ProbeHostResponse) {
	var total time.Duration
	for i := range count {
		if i > 0 {
			select {
			case <-ctx.Done():
			case <-time.After(pingPause):
			}
		}
		if ctx.Err() != nil {
			return
		}
		rtt, err := c.pinger().Ping(ctx, addr, netwatch.ProbeTimeout)
		if errors.Is(err, netwatch.ErrUnavailable) {
			res.PingError = err.Error()
			return
		}
		if ctx.Err() != nil {
			return
		}
		res.PingSent++
		if err == nil {
			res.PingReceived++
			total += rtt
		}
	}
	if res.PingReceived > 0 {
		res.PingRtt = durationpb.New(total / time.Duration(res.PingReceived))
	}
}

// connect opens one TCP connection and closes it at once.
func (c *Checker) connect(ctx context.Context, addr netip.Addr, port uint16) *agentv1.TcpPortProbe {
	ctx, cancel := context.WithTimeout(ctx, ConnectTimeout)
	defer cancel()
	dial := c.Dial
	if dial == nil {
		dial = (&net.Dialer{}).DialContext
	}
	start := time.Now()
	conn, err := dial(ctx, "tcp", netip.AddrPortFrom(addr, port).String())
	rtt := time.Since(start)
	p := &agentv1.TcpPortProbe{Port: uint32(port)}
	var ne net.Error
	switch {
	case err == nil:
		conn.Close()
		p.Result, p.Rtt = TCPOpen, durationpb.New(rtt)
	case errors.Is(err, syscall.ECONNREFUSED):
		p.Result, p.Rtt = TCPRefused, durationpb.New(rtt)
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
		p.Result = TCPTimeout
	default:
		p.Result, p.Error = TCPError, dialCause(err)
	}
	return p
}

// dialCause is the system's reason ("no route to host") without the
// addresses net puts around it.
func dialCause(err error) string {
	var se *os.SyscallError
	if errors.As(err, &se) {
		return se.Err.Error()
	}
	var oe *net.OpError
	if errors.As(err, &oe) && oe.Err != nil {
		return oe.Err.Error()
	}
	return err.Error()
}

// sameSubnet reports whether addr is on one of this node's interface
// subnets (not a host route, not loopback).
func (c *Checker) sameSubnet(addr netip.Addr) bool {
	list := c.LocalPrefixes
	if list == nil {
		list = interfacePrefixes
	}
	prefixes, err := list()
	if err != nil {
		return false
	}
	for _, p := range prefixes {
		if p.Addr().IsLoopback() || p.Bits() >= p.Addr().BitLen() {
			continue
		}
		if p.Masked().Contains(addr) {
			return true
		}
	}
	return false
}

func interfacePrefixes() ([]netip.Prefix, error) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for _, a := range addrs {
		n, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		ip, ok := netip.AddrFromSlice(n.IP)
		if !ok {
			continue
		}
		ones, _ := n.Mask.Size()
		out = append(out, netip.PrefixFrom(ip.Unmap(), ones))
	}
	return out, nil
}

// neighborStates are the states `ip neigh` prints.
var neighborStates = map[string]bool{
	"REACHABLE": true, "STALE": true, "DELAY": true, "PROBE": true, "FAILED": true,
	"INCOMPLETE": true, "NOARP": true, "PERMANENT": true, "NONE": true,
}

// neighbor reads the neighbor table's state for addr (`ip neigh show to
// <addr>`): "" when there is no entry.
func (c *Checker) neighbor(ctx context.Context, addr netip.Addr) string {
	state := ""
	_ = c.run(ctx, func(line string) {
		if s := neighborState(line, addr); s != "" {
			state = s
		}
	}, "ip", "neigh", "show", "to", addr.String())
	return state
}

// neighborState reads the state out of one `ip neigh` line about addr,
// such as "192.168.1.1 dev eth0 lladdr 00:11:22:33:44:55 REACHABLE".
func neighborState(line string, addr netip.Addr) string {
	fields := strings.Fields(line)
	if len(fields) < 2 {
		return ""
	}
	if a, err := netip.ParseAddr(fields[0]); err != nil || a.Unmap() != addr {
		return ""
	}
	for i := len(fields) - 1; i > 0; i-- {
		if neighborStates[fields[i]] {
			return fields[i]
		}
	}
	return ""
}
