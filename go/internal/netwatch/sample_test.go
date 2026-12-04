package netwatch

import (
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 4, 10, 50, 0, 0, time.UTC)

func measurement(at time.Duration, c Counters, gw, net string, panel bool) Sample {
	return Sample{
		Time: t0.Add(at), Interface: "eth0", Carrier: CarrierUp, Counters: &c,
		GwProbe: Probe{State: gw}, NetProbe: Probe{State: net}, Panel: panel,
	}
}

func TestAggregatorFoldsMinutes(t *testing.T) {
	var a aggregator
	var done []*Minute
	add := func(s Sample) {
		if m := a.add(s); m != nil {
			done = append(done, m)
		}
	}
	// 10:50: three samples; the first has no previous one, so no delta.
	add(measurement(30*time.Second, Counters{RxBytes: 1000, TxBytes: 500, RxPackets: 10, TxPackets: 5}, ProbeOK, ProbeOK, true))
	add(measurement(40*time.Second, Counters{RxBytes: 3000, TxBytes: 900, RxPackets: 30, TxPackets: 9, RxDropped: 1}, ProbeLost, ProbeOK, true))
	down := measurement(50*time.Second, Counters{RxBytes: 3500, TxBytes: 1000, RxPackets: 35, TxPackets: 10, RxDropped: 1}, ProbeLost, ProbeLost, false)
	down.Carrier = CarrierDown
	add(down)
	// 10:51: the counters went down (a reset): the new value counts.
	add(measurement(60*time.Second, Counters{RxBytes: 200, TxBytes: 100, RxPackets: 2, TxPackets: 1}, ProbeOK, ProbeOK, true))
	// No ICMP socket: not sent, not lost.
	add(measurement(70*time.Second, Counters{RxBytes: 300, TxBytes: 150, RxPackets: 3, TxPackets: 2}, ProbeUnavailable, ProbeUnavailable, true))
	// 10:53 after a gap of more than 30 s: no delta across it.
	add(measurement(3*time.Minute, Counters{RxBytes: 9_000_000, TxBytes: 9_000_000, RxPackets: 9000, TxPackets: 9000}, ProbeOK, ProbeOK, true))
	if m := a.flush(); m != nil {
		done = append(done, m)
	}
	if a.flush() != nil {
		t.Fatal("a second flush returned a minute")
	}

	if len(done) != 3 {
		t.Fatalf("minutes = %d, want 3: %+v", len(done), done)
	}
	m := done[0]
	if !m.Start.Equal(t0) || m.Samples != 3 || m.Interface != "eth0" {
		t.Fatalf("first minute = %+v", m)
	}
	if m.RxBytes != 2500 || m.TxBytes != 500 || m.RxPackets != 25 || m.TxPackets != 5 || m.RxDropped != 1 || m.RxErrors != 0 {
		t.Fatalf("first minute counters = %+v", m.Counters)
	}
	if m.ProbesSent != 3 || m.GatewayLost != 2 || m.InternetLost != 1 || !m.CarrierDown || m.PanelConnected {
		t.Fatalf("first minute probes = %+v", m)
	}
	m = done[1]
	if m.RxBytes != 200+100 || m.TxBytes != 100+50 || m.RxPackets != 2+1 || m.TxPackets != 1+1 {
		t.Fatalf("reset minute counters = %+v", m.Counters)
	}
	if m.ProbesSent != 1 || m.GatewayLost != 0 || m.CarrierDown || !m.PanelConnected || m.Samples != 2 {
		t.Fatalf("reset minute = %+v", m)
	}
	m = done[2]
	if !m.Start.Equal(t0.Add(3*time.Minute)) || m.RxBytes != 0 || m.TxBytes != 0 {
		t.Fatalf("after the gap = %+v", m)
	}
}

func TestAggregatorSkipsOtherInterfaceAndMissingCounters(t *testing.T) {
	var a aggregator
	a.add(measurement(0, Counters{RxBytes: 100}, ProbeOK, ProbeOK, true))
	other := measurement(10*time.Second, Counters{RxBytes: 5_000_000}, ProbeOK, ProbeOK, true)
	other.Interface = "eth1"
	a.add(other)
	blind := measurement(20*time.Second, Counters{}, ProbeOK, ProbeOK, true)
	blind.Interface, blind.Counters = "eth1", nil
	a.add(blind)
	a.add(measurement(30*time.Second, Counters{RxBytes: 50}, ProbeOK, ProbeOK, true))
	m := a.flush()
	if m.RxBytes != 0 || m.Samples != 4 || m.Interface != "eth0" {
		t.Fatalf("minute = %+v", m)
	}
}

func TestDelta(t *testing.T) {
	for _, c := range []struct{ prev, cur, want uint64 }{{10, 15, 5}, {10, 10, 0}, {10, 3, 3}, {^uint64(0), 7, 7}} {
		if got := delta(c.prev, c.cur); got != c.want {
			t.Errorf("delta(%d, %d) = %d, want %d", c.prev, c.cur, got, c.want)
		}
	}
}

func TestMergeMinutes(t *testing.T) {
	rows := []Minute{
		{Start: t0, Samples: 3, Counters: Counters{RxBytes: 10}, ProbesSent: 3, GatewayLost: 1, CarrierDown: true, PanelConnected: true, Interface: "eth0"},
		{Start: t0, Samples: 2, Counters: Counters{RxBytes: 5}, ProbesSent: 2, InternetLost: 2, Interface: "eth0"},
		{Start: t0.Add(time.Minute), Samples: 6},
	}
	got := mergeMinutes(rows)
	if len(got) != 2 {
		t.Fatalf("merged = %+v", got)
	}
	m := got[0]
	if m.Samples != 5 || m.RxBytes != 15 || m.ProbesSent != 5 || m.GatewayLost != 1 || m.InternetLost != 2 || !m.CarrierDown || m.PanelConnected {
		t.Fatalf("merged minute = %+v", m)
	}
	if rows[0].Samples != 3 {
		t.Fatal("the input was changed")
	}
	if mergeMinutes(nil) != nil && len(mergeMinutes(nil)) != 0 {
		t.Fatal("nil input")
	}
}
