package incidentcheck

import (
	"slices"
	"strings"
	"testing"
	"time"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/netwatch"
)

type fakeRecorder struct {
	samples          []netwatch.Sample
	minutes          []netwatch.Minute
	samplesOn, minOn bool
	since, until     time.Time
}

func (f *fakeRecorder) Samples(since, until time.Time) ([]netwatch.Sample, error) {
	f.since, f.until = since, until
	return f.samples, nil
}

func (f *fakeRecorder) Minutes(since, until time.Time) ([]netwatch.Minute, error) {
	f.since, f.until = since, until
	return f.minutes, nil
}

func (f *fakeRecorder) Settings() (bool, bool) { return f.samplesOn, f.minOn }
func (f *fakeRecorder) Interface() string      { return "eth0" }

var base = time.Date(2026, 12, 4, 10, 50, 0, 0, time.UTC)

func at(d string) time.Time {
	dur, err := time.ParseDuration(d)
	if err != nil {
		panic(err)
	}
	return base.Add(dur)
}

func sample(t time.Time, gw, net string, panel bool) netwatch.Sample {
	s := netwatch.Sample{Time: t, Interface: "eth0", Carrier: netwatch.CarrierUp, GwProbe: netwatch.Probe{State: gw}, NetProbe: netwatch.Probe{State: net}, Panel: panel}
	if gw == netwatch.ProbeOK {
		s.GwProbe.RTT = 400 * time.Microsecond
	}
	if net == netwatch.ProbeOK {
		s.NetProbe.RTT = 12 * time.Millisecond
	}
	return s
}

func mark(t time.Time, m string) netwatch.Sample { return netwatch.Sample{Time: t, Mark: m} }

func TestFoldSamplesMarksGaps(t *testing.T) {
	ok, lost := netwatch.ProbeOK, netwatch.ProbeLost
	samples := []netwatch.Sample{
		mark(at("0s"), netwatch.MarkStart),
		sample(at("0s"), ok, ok, true),
		sample(at("10s"), ok, ok, true),
		sample(at("20s"), ok, ok, true),
		sample(at("30s"), lost, lost, false),
		sample(at("40s"), lost, lost, false),
		// Power cut: nothing for 7m 20s, no stop before it.
		mark(at("8m0s"), netwatch.MarkStart),
		sample(at("8m0s"), ok, ok, false),
		sample(at("8m10s"), ok, ok, true),
		mark(at("8m15s"), netwatch.MarkStop),
		// A clean restart.
		mark(at("10m0s"), netwatch.MarkStart),
		sample(at("10m0s"), ok, ok, true),
	}
	samples[5].GwProbe.Why = "no default route"
	samples[5].Carrier = netwatch.CarrierDown
	lines, gaps := foldSamples(samples, true)
	want := []string{
		"10:50:00 recorder started",
		"10:50:00-10:50:20 (3 samples) gateway ok 0.4 ms, internet ok 12.0 ms, carrier up, panel connected",
		"10:50:30 (1 sample) gateway lost, internet lost, carrier up, panel disconnected",
		"10:50:40 (1 sample) gateway lost (no default route), internet lost, carrier down, panel disconnected",
		"10:50:40-10:58:00 no samples for 7m 20s (the agent was not running or the machine was off; no clean stop was recorded before it, as after a power cut, a crash or a hang)",
		"10:58:00 recorder started",
		"10:58:00 (1 sample) gateway ok 0.4 ms, internet ok 12.0 ms, carrier up, panel disconnected",
		"10:58:10 (1 sample) gateway ok 0.4 ms, internet ok 12.0 ms, carrier up, panel connected",
		"10:58:15 the agent stopped cleanly (a service stop, an update or a clean shutdown)",
		"10:58:15-11:00:00 no samples for 1m 45s (the agent had stopped cleanly before it)",
		"11:00:00 recorder started",
		"11:00:00 (1 sample) gateway ok 0.4 ms, internet ok 12.0 ms, carrier up, panel connected",
	}
	if gaps != 2 || !slices.Equal(lines, want) {
		t.Fatalf("gaps %d, lines:\n%s", gaps, strings.Join(lines, "\n"))
	}

	// Across days the date is in every time; a changed interface is named.
	other := sample(at("24h"), ok, ok, true)
	other.Interface = "eth1"
	lines, _ = foldSamples([]netwatch.Sample{sample(at("0s"), ok, ok, true), sample(at("10s"), ok, ok, true), other}, false)
	if !strings.HasPrefix(lines[0], "12-04 10:50:00-12-04 10:50:10 (2 samples)") || !strings.HasSuffix(lines[0], "interface eth0") ||
		!strings.HasSuffix(lines[2], "interface eth1") {
		t.Fatalf("lines = %q", lines)
	}
}

func TestRecorderCheck(t *testing.T) {
	c, _ := checker(t, nil)
	rec := &fakeRecorder{}
	c.Recorder = rec
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_RECORDER, time.Time{}, time.Time{})
	if !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "samples are off") {
		t.Fatalf("off = %q", res.GetOutput())
	}
	rec.samplesOn = true
	rec.samples = []netwatch.Sample{mark(at("0s"), netwatch.MarkStart)}
	res = check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_RECORDER, time.Time{}, time.Time{})
	if !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "it was not recording then") {
		t.Fatalf("no data = %q", res.GetOutput())
	}
	rec.samples = append(rec.samples, sample(at("0s"), netwatch.ProbeOK, netwatch.ProbeOK, true), sample(at("1m"), netwatch.ProbeOK, netwatch.ProbeOK, true))
	res = check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_RECORDER, time.Time{}, time.Time{})
	out := res.GetOutput()
	if res.GetUnavailable() || !strings.Contains(out, "2 samples, the first at 2026-12-04 10:50:00 UTC, the last at 2026-12-04 10:51:00 UTC; 1 gaps") ||
		!strings.Contains(out, "Main interface now: eth0.") || !strings.Contains(out, "10:50:00-10:51:00 no samples for 1m 0s") {
		t.Fatalf("output = %s", out)
	}
	if !rec.since.Equal(now.Add(-time.Hour)) || !rec.until.Equal(now) {
		t.Fatalf("window = %v %v", rec.since, rec.until)
	}
}

func TestTrafficCheck(t *testing.T) {
	c, _ := checker(t, nil)
	rec := &fakeRecorder{}
	c.Recorder = rec
	if res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_TRAFFIC, time.Time{}, time.Time{}); !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "per-minute history is off") {
		t.Fatalf("off = %q", res.GetOutput())
	}
	rec.minOn = true
	if res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_TRAFFIC, time.Time{}, time.Time{}); !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "not counting then") {
		t.Fatalf("no data = %q", res.GetOutput())
	}
	minute := func(start string, rx uint64, netLost uint32, panel bool) netwatch.Minute {
		return netwatch.Minute{Start: at(start), Interface: "eth0", Samples: 6, Counters: netwatch.Counters{RxBytes: rx, TxBytes: rx / 2, RxPackets: rx / 1000},
			ProbesSent: 6, InternetLost: netLost, PanelConnected: panel}
	}
	rec.minutes = []netwatch.Minute{
		minute("0s", 2<<20, 0, true),
		minute("1m", 4<<20, 0, true),
		minute("2m", 0, 6, false),
		minute("3m", 0, 6, false),
		// 7 minutes missing.
		minute("11m", 1<<20, 0, true),
	}
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_TRAFFIC, time.Time{}, time.Time{})
	if res.GetUnavailable() || len(res.GetMinutes()) != 5 {
		t.Fatalf("res = %v", res)
	}
	m := res.GetMinutes()[2]
	if !m.GetStart().AsTime().Equal(at("2m")) || m.GetRxBytes() != 0 || m.GetInternetLost() != 6 || m.GetProbesSent() != 6 || m.GetPanelConnected() {
		t.Fatalf("minute = %v", m)
	}
	if !rec.since.Equal(now.Add(-time.Hour).Truncate(time.Minute)) {
		t.Fatalf("since = %v", rec.since)
	}
	lines := strings.Split(res.GetOutput(), "\n")
	var rows []string
	for _, l := range lines {
		if strings.HasPrefix(l, "10:") || strings.HasPrefix(l, "11:") || strings.HasPrefix(l, "-- ") {
			rows = append(rows, strings.Join(strings.Fields(l), " "))
		}
	}
	want := []string{
		"10:50 10:51 2 eth0 3.0MiB 1.5MiB 3145 0 0 0 12 0 0 up connected",
		"10:52 10:53 2 eth0 0B 0B 0 0 0 0 12 0 12 up disconnected",
		"-- no minutes from 10:54 to 11:01 (7m 0s): the agent was not running, the machine was off or the recorder was off --",
		"11:01 11:01 1 eth0 1.0MiB 512.0KiB 1048 0 0 0 6 0 0 up connected",
	}
	if !slices.Equal(rows, want) {
		t.Fatalf("rows:\n%s\noutput:\n%s", strings.Join(rows, "\n"), res.GetOutput())
	}
	// The columns line up across the note.
	if i, j := strings.Index(res.GetOutput(), "10:50  10:51"), strings.Index(res.GetOutput(), "11:01  11:01  1     eth0"); i < 0 || j < 0 {
		t.Fatalf("not aligned:\n%s", res.GetOutput())
	}
}
