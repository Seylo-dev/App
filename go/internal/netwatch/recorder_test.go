package netwatch

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakePinger answers the gateway and loses 1.1.1.1 while internetDown.
type fakePinger struct {
	internetDown atomic.Bool
	noSocket     atomic.Bool
	calls        atomic.Int32
}

func (p *fakePinger) Ping(ctx context.Context, addr netip.Addr, _ time.Duration) (time.Duration, error) {
	p.calls.Add(1)
	switch {
	case p.noSocket.Load():
		return 0, fmt.Errorf("%w: operation not permitted", ErrUnavailable)
	case addr == Internet && p.internetDown.Load():
		return 0, fmt.Errorf("%w: network is unreachable", ErrLost)
	case addr == Internet:
		return 12 * time.Millisecond, nil
	}
	return 400 * time.Microsecond, nil
}

// fakeClock is a settable clock.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) Add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// machine is a fake /proc and /sys with one interface whose counters
// tests move.
type machine struct {
	t    *testing.T
	root string
}

func newMachine(t *testing.T) *machine {
	hex := fmt.Sprintf("%08X", binary.NativeEndian.Uint32(netip.MustParseAddr("192.168.1.1").AsSlice()))
	m := &machine{t: t, root: fakeRoot(t, map[string]string{
		"proc/net/route":               routeHeader + "eth0\t00000000\t" + hex + "\t0003\t0\t0\t100\t00000000\t0\t0\t0\n",
		"sys/class/net/eth0/operstate": "up\n",
		"sys/class/net/eth0/carrier":   "1\n",
	})}
	m.counters(0)
	return m
}

func (m *machine) counters(rx uint64) {
	dir := filepath.Join(m.root, "sys/class/net/eth0/statistics")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		m.t.Fatal(err)
	}
	for name, v := range map[string]uint64{"rx_bytes": rx, "tx_bytes": rx / 2, "rx_packets": rx / 100, "tx_packets": rx / 200, "rx_errors": 0, "rx_dropped": 0} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(strconv.FormatUint(v, 10)+"\n"), 0o644); err != nil {
			m.t.Fatal(err)
		}
	}
}

func (m *machine) carrier(up bool) {
	v := "0\n"
	if up {
		v = "1\n"
	}
	if err := os.WriteFile(filepath.Join(m.root, "sys/class/net/eth0/carrier"), []byte(v), 0o644); err != nil {
		m.t.Fatal(err)
	}
}

func (m *machine) noRoute() {
	if err := os.WriteFile(filepath.Join(m.root, "proc/net/route"), []byte(routeHeader), 0o644); err != nil {
		m.t.Fatal(err)
	}
}

func TestRecorderSamplesMinutesAndMarks(t *testing.T) {
	m := newMachine(t)
	clock := &fakeClock{t: time.Date(2026, 12, 4, 10, 50, 0, 0, time.UTC)}
	pinger := &fakePinger{}
	var connected atomic.Bool
	connected.Store(true)
	r := New(Options{Dir: filepath.Join(t.TempDir(), "netwatch"), Root: m.root, Pinger: pinger, Connected: connected.Load, Now: clock.Now})
	ctx := context.Background()

	// Off: no probes, no files.
	if r.follow() {
		t.Fatal("follow started with both parts off")
	}
	r.sample(ctx)
	if pinger.calls.Load() != 0 {
		t.Fatal("probed while off")
	}

	r.SetSettings(true, true)
	if !r.follow() {
		t.Fatal("turning on did not ask for a sample")
	}
	for i := range 8 { // 10:50:00 .. 10:51:10
		if i == 3 {
			pinger.internetDown.Store(true)
			connected.Store(false)
		}
		if i == 4 {
			m.carrier(false)
		}
		if i == 6 {
			pinger.internetDown.Store(false)
			connected.Store(true)
			m.carrier(true)
		}
		m.counters(uint64(i) * 1000)
		r.sample(ctx)
		clock.Add(10 * time.Second)
	}
	// Samples off, minutes on: the minute goes on, the samples file gets
	// an "off" mark.
	r.SetSettings(false, true)
	r.follow()
	m.counters(9000)
	r.sample(ctx) // 10:51:20
	r.halt(MarkStop)

	day := time.Date(2026, 12, 4, 0, 0, 0, 0, time.UTC)
	samples, err := r.Samples(day, day.Add(24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 10 || samples[0].Mark != MarkStart || samples[9].Mark != MarkOff {
		t.Fatalf("samples = %d %+v", len(samples), samples)
	}
	s := samples[1]
	if s.Interface != "eth0" || s.Gateway != "192.168.1.1" || s.GwProbe != (Probe{State: ProbeOK, RTT: 400 * time.Microsecond}) ||
		s.NetProbe.State != ProbeOK || s.Carrier != CarrierUp || s.OperState != "up" || !s.Panel || s.Counters == nil {
		t.Fatalf("first sample = %+v", s)
	}
	if s := samples[4]; s.NetProbe != (Probe{State: ProbeLost, Why: "network is unreachable"}) || s.Panel {
		t.Fatalf("cut sample = %+v", s)
	}
	if s := samples[5]; s.Carrier != CarrierDown {
		t.Fatalf("carrier sample = %+v", s)
	}

	minutes, err := r.Minutes(day, day.Add(24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if len(minutes) != 2 {
		t.Fatalf("minutes = %+v", minutes)
	}
	first, second := minutes[0], minutes[1]
	if first.Samples != 6 || first.RxBytes != 5000 || first.ProbesSent != 6 || first.InternetLost != 3 || first.GatewayLost != 0 ||
		!first.CarrierDown || first.PanelConnected {
		t.Fatalf("10:50 = %+v", first)
	}
	// The minute in progress was written when the agent stopped.
	if second.Samples != 3 || second.RxBytes != 4000 || second.CarrierDown || !second.PanelConnected || second.InternetLost != 0 {
		t.Fatalf("10:51 = %+v", second)
	}
	for _, name := range []string{"samples-2026-12-04.jsonl", "minutes-2026-12-04.jsonl"} {
		if info, err := os.Stat(filepath.Join(r.opts.Dir, name)); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("%s: %v %v", name, info, err)
		}
	}
}

func TestRecorderWithoutRouteOrSocket(t *testing.T) {
	m := newMachine(t)
	clock := &fakeClock{t: time.Date(2026, 12, 4, 10, 50, 0, 0, time.UTC)}
	pinger := &fakePinger{}
	r := New(Options{Dir: t.TempDir(), Root: m.root, Pinger: pinger, Now: clock.Now})
	r.SetSettings(true, false)
	r.follow()
	r.sample(context.Background())
	m.noRoute()
	pinger.noSocket.Store(true)
	clock.Add(10 * time.Second)
	r.sample(context.Background())
	if got := r.Interface(); got != "eth0" {
		t.Fatalf("Interface without a route = %q, want the last seen", got)
	}
	r.halt(MarkStop)
	samples, err := r.Samples(clock.Now().Add(-time.Hour), clock.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 4 || samples[3].Mark != MarkStop {
		t.Fatalf("samples = %+v", samples)
	}
	s := samples[2]
	if s.Interface != "eth0" || s.Gateway != "" || s.GwProbe != (Probe{State: ProbeLost, Why: "no default route"}) ||
		s.NetProbe != (Probe{State: ProbeUnavailable, Why: "no ICMP socket"}) || s.Panel {
		t.Fatalf("sample = %+v", s)
	}
	if _, err := os.Stat(filepath.Join(r.opts.Dir, "minutes-2026-12-04.jsonl")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("minutes written while off")
	}
}

// TestRecorderRun runs the real loop: it prunes at start, samples on its
// ticker, and writes a stop mark when the agent stops.
func TestRecorderRun(t *testing.T) {
	m := newMachine(t)
	dir := t.TempDir()
	old := filepath.Join(dir, "samples-2020-01-01.jsonl")
	if err := os.WriteFile(old, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := New(Options{Dir: dir, Root: m.root, Pinger: &fakePinger{}, Interval: 5 * time.Millisecond})
	r.SetSettings(true, true)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- r.Run(ctx) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		samples, err := r.Samples(time.Now().Add(-time.Hour), time.Now().Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		if len(samples) >= 4 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("samples after 5 s = %d", len(samples))
		}
		time.Sleep(5 * time.Millisecond)
	}
	// Turning both off stops the probes and closes the files.
	r.SetSettings(false, false)
	for {
		samples, _ := r.Samples(time.Now().Add(-time.Hour), time.Now().Add(time.Hour))
		if len(samples) > 0 && samples[len(samples)-1].Mark == MarkOff {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no off mark")
		}
		time.Sleep(5 * time.Millisecond)
	}
	r.SetSettings(true, false)
	time.Sleep(20 * time.Millisecond)
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	samples, _ := r.Samples(time.Now().Add(-time.Hour), time.Now().Add(time.Hour))
	if last := samples[len(samples)-1]; last.Mark != MarkStop {
		t.Fatalf("last record = %+v", last)
	}
	if _, err := os.Stat(old); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("old file not pruned at start")
	}
}

func TestICMPPingerLoopback(t *testing.T) {
	p := &ICMPPinger{}
	rtt, err := p.Ping(context.Background(), netip.MustParseAddr("127.0.0.1"), time.Second)
	if errors.Is(err, ErrUnavailable) {
		t.Skipf("no ICMP socket here: %v", err)
	}
	if err != nil || rtt <= 0 {
		t.Fatalf("ping 127.0.0.1 = %v, %v", rtt, err)
	}
	// A cancelled ping returns at once.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	if _, err := p.Ping(ctx, netip.MustParseAddr("192.0.2.1"), 5*time.Second); err == nil || time.Since(start) > time.Second {
		t.Fatalf("cancelled ping = %v after %s", err, time.Since(start))
	}
}
