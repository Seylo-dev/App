package incidentcheck

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/netwatch"
	"github.com/seylo-dev/app/go/internal/rpc"
)

func TestProbeHostValidation(t *testing.T) {
	c, f := checker(t, func([]string) (string, error) { return "", nil })
	c.Pinger = &countingPinger{}
	for _, req := range []*agentv1.ProbeHostRequest{
		{Address: "example.com"},
		{Address: ""},
		{Address: "10.0.0.1:22"},
		{Address: "0.0.0.0"},
		{Address: "::"},
		{Address: "224.0.0.1"},
		{Address: "ff02::1"},
		{Address: "255.255.255.255"},
		{Address: "127.0.0.1"},
		{Address: "::1"},
		{Address: "::ffff:127.0.0.1"},
		{Address: "fe80::1%eth0"},
		{Address: "10.0.0.1", PingCount: 6},
		{Address: "10.0.0.1", TcpPorts: []uint32{1, 2, 3, 4, 5}},
		{Address: "10.0.0.1", TcpPorts: []uint32{0}},
		{Address: "10.0.0.1", TcpPorts: []uint32{65536}},
	} {
		_, err := c.Probe(context.Background(), req)
		if s := rpc.StatusOf(err); s.GetCode() != agentv1.StatusCode_STATUS_CODE_INVALID_ARGUMENT {
			t.Errorf("%v: status = %v", req, s)
		}
	}
	if len(f.calls) != 0 || c.Pinger.(*countingPinger).n.Load() != 0 {
		t.Fatal("a refused request probed")
	}
}

// countingPinger loses every second ping, or has no socket.
type countingPinger struct {
	n        atomic.Int32
	noSocket bool
}

func (p *countingPinger) Ping(_ context.Context, _ netip.Addr, _ time.Duration) (time.Duration, error) {
	n := p.n.Add(1)
	if p.noSocket {
		return 0, fmt.Errorf("%w: operation not permitted", netwatch.ErrUnavailable)
	}
	if n%2 == 0 {
		return 0, netwatch.ErrLost
	}
	return time.Duration(n) * time.Millisecond, nil
}

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }

func TestProbeHost(t *testing.T) {
	c, f := checker(t, func(argv []string) (string, error) {
		return "192.168.1.20 dev eth0 lladdr 00:11:22:33:44:55 REACHABLE\n", nil
	})
	pinger := &countingPinger{}
	c.Pinger = pinger
	c.LocalPrefixes = func() ([]netip.Prefix, error) {
		return []netip.Prefix{netip.MustParsePrefix("127.0.0.1/8"), netip.MustParsePrefix("203.0.113.5/32"), netip.MustParsePrefix("192.168.1.5/24")}, nil
	}
	var mu sync.Mutex
	var dialed []string
	c.Dial = func(_ context.Context, network, address string) (net.Conn, error) {
		mu.Lock()
		dialed = append(dialed, network+" "+address)
		mu.Unlock()
		op := func(err error) error {
			return &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", err)}
		}
		switch address {
		case "192.168.1.20:22":
			a, b := net.Pipe()
			b.Close()
			return a, nil
		case "192.168.1.20:80":
			return nil, op(syscall.ECONNREFUSED)
		case "192.168.1.20:443":
			return nil, &net.OpError{Op: "dial", Net: "tcp", Err: timeoutError{}}
		}
		return nil, op(syscall.EHOSTUNREACH)
	}
	res, err := c.Probe(context.Background(), &agentv1.ProbeHostRequest{Address: "192.168.1.20", TcpPorts: []uint32{22, 80, 443, 8080}})
	if err != nil {
		t.Fatal(err)
	}
	// 3 pings, the second lost.
	if res.GetPingSent() != 3 || res.GetPingReceived() != 2 || res.GetPingRtt().AsDuration() != 2*time.Millisecond || res.GetPingError() != "" {
		t.Fatalf("ping = %d/%d %v %q", res.GetPingReceived(), res.GetPingSent(), res.GetPingRtt().AsDuration(), res.GetPingError())
	}
	if !res.GetSameSubnet() || res.GetNeighborState() != "REACHABLE" {
		t.Fatalf("same subnet %v, neighbor %q", res.GetSameSubnet(), res.GetNeighborState())
	}
	got := map[uint32]string{}
	if len(res.GetTcp()) != 4 || res.GetTcp()[0].GetPort() != 22 || res.GetTcp()[0].GetRtt() == nil {
		t.Fatalf("tcp = %v", res.GetTcp())
	}
	for _, p := range res.GetTcp() {
		got[p.GetPort()] = p.GetResult() + " " + p.GetError()
	}
	want := map[uint32]string{22: "open ", 80: "refused ", 443: "timeout ", 8080: "error no route to host"}
	for port, w := range want {
		if got[port] != w {
			t.Errorf("port %d = %q, want %q", port, got[port], w)
		}
	}
	if !slices.Contains(dialed, "tcp 192.168.1.20:22") {
		t.Fatalf("dialed = %v", dialed)
	}
	if argv := f.called("ip")[0]; !slices.Equal(argv, []string{"ip", "neigh", "show", "to", "192.168.1.20"}) {
		t.Fatalf("argv = %v", argv)
	}

	// Another network: no neighbor table read. No ICMP socket: ping_error.
	f.calls = nil
	c.Pinger = &countingPinger{noSocket: true}
	res, err = c.Probe(context.Background(), &agentv1.ProbeHostRequest{Address: "2001:db8::7", PingCount: 5})
	if err != nil {
		t.Fatal(err)
	}
	if res.GetSameSubnet() || res.GetNeighborState() != "" || res.GetPingSent() != 0 || res.GetPingError() == "" || len(f.called("ip")) != 0 {
		t.Fatalf("res = %v, calls %v", res, f.calls)
	}
}

func TestNeighborState(t *testing.T) {
	addr := netip.MustParseAddr("10.0.0.7")
	for line, want := range map[string]string{
		"10.0.0.7 dev eth0 lladdr 00:11:22:33:44:55 STALE":        "STALE",
		"10.0.0.7 dev eth0 lladdr 00:11:22:33:44:55 router DELAY": "DELAY",
		"10.0.0.7 dev eth0  FAILED":                               "FAILED",
		"10.0.0.7 dev eth0  INCOMPLETE":                           "INCOMPLETE",
		"10.0.0.8 dev eth0 lladdr 00:11:22:33:44:55 REACHABLE":    "",
		"": "",
	} {
		if got := neighborState(line, addr); got != want {
			t.Errorf("%q = %q, want %q", line, got, want)
		}
	}
}
