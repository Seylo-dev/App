package incidentcheck

import (
	"context"
	"fmt"
	"strings"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/netwatch"
)

// --- TRAFFIC ---

func (c *Checker) traffic(_ context.Context, w window) *result {
	if c.Recorder == nil {
		return unavailableResult("This agent has no connectivity recorder.")
	}
	minutes, err := c.Recorder.Minutes(w.since.Truncate(time.Minute), w.until)
	if err != nil {
		return unavailableResult("The connectivity recorder's minutes could not be read: " + err.Error())
	}
	if len(minutes) == 0 {
		_, on := c.Recorder.Settings()
		if !on {
			return unavailableResult("The connectivity recorder has no minutes in this window, and its per-minute history is off on this node.")
		}
		return unavailableResult("The connectivity recorder has no minutes in this window: it was not counting then (the agent was not running, the machine was off, or the window is older than the 14 days minutes are kept).")
	}
	minutes = minutes[max(len(minutes)-MaxMinutes, 0):]
	r := &result{minutes: make([]*agentv1.TrafficMinute, 0, len(minutes))}
	for _, m := range minutes {
		r.minutes = append(r.minutes, &agentv1.TrafficMinute{
			Start:          timestamppb.New(m.Start),
			RxBytes:        m.RxBytes,
			TxBytes:        m.TxBytes,
			RxPackets:      m.RxPackets,
			TxPackets:      m.TxPackets,
			RxErrors:       m.RxErrors,
			RxDropped:      m.RxDropped,
			ProbesSent:     m.ProbesSent,
			GatewayLost:    m.GatewayLost,
			InternetLost:   m.InternetLost,
			CarrierDown:    m.CarrierDown,
			PanelConnected: m.PanelConnected,
		})
	}
	count := fmt.Sprintf("%d minutes", len(minutes))
	if len(minutes) == 1 {
		count = "1 minute"
	}
	r.h("Per-minute counters of the main interface from the connectivity recorder, %s from %s to %s (UTC).",
		count, minutes[0].Start.Format("2006-01-02 15:04"), minutes[len(minutes)-1].Start.Format("2006-01-02 15:04"))
	r.h("Runs of minutes in the same state are one row: rx and tx are per minute (the run's average), errors, drops and probes are the run's totals. Each minute probes the gateway and 1.1.1.1 six times.")
	r.body = trafficTable(minutes, oneDay(w))
	return r
}

// minuteKey is what folds minutes into one row.
type minuteKey struct {
	iface              string
	gwLost, netLost    bool
	carrierDown, panel bool
	noRx, noProbes     bool
}

func keyOfMinute(m netwatch.Minute) minuteKey {
	return minuteKey{
		iface:       m.Interface,
		gwLost:      m.GatewayLost > 0,
		netLost:     m.InternetLost > 0,
		carrierDown: m.CarrierDown,
		panel:       m.PanelConnected,
		noRx:        m.RxPackets == 0,
		noProbes:    m.ProbesSent == 0,
	}
}

// trafficTable folds minutes into rows and marks missing minutes.
func trafficTable(minutes []netwatch.Minute, sameDay bool) []string {
	t := &table{}
	t.row("from", "to", "mins", "if", "rx/min", "tx/min", "rx_pkts/min", "tx_pkts/min", "rx_err", "rx_drop", "probes", "gw_lost", "net_lost", "carrier", "panel")
	stamp := func(t time.Time) string {
		if sameDay {
			return t.Format("15:04")
		}
		return t.Format("01-02 15:04")
	}
	var run []netwatch.Minute
	flush := func() {
		if len(run) == 0 {
			return
		}
		var sum netwatch.Minute
		for _, m := range run {
			sum.RxBytes += m.RxBytes
			sum.TxBytes += m.TxBytes
			sum.RxPackets += m.RxPackets
			sum.TxPackets += m.TxPackets
			sum.RxErrors += m.RxErrors
			sum.RxDropped += m.RxDropped
			sum.ProbesSent += m.ProbesSent
			sum.GatewayLost += m.GatewayLost
			sum.InternetLost += m.InternetLost
		}
		n := uint64(len(run))
		first, last := run[0], run[len(run)-1]
		carrier := "up"
		if first.CarrierDown {
			carrier = "down"
		}
		panel := "disconnected"
		if first.PanelConnected {
			panel = "connected"
		}
		t.row(stamp(first.Start), stamp(last.Start), fmt.Sprint(n), orDash(first.Interface),
			bytesText(sum.RxBytes/n), bytesText(sum.TxBytes/n), fmt.Sprint(sum.RxPackets/n), fmt.Sprint(sum.TxPackets/n),
			fmt.Sprint(sum.RxErrors), fmt.Sprint(sum.RxDropped), fmt.Sprint(sum.ProbesSent), fmt.Sprint(sum.GatewayLost),
			fmt.Sprint(sum.InternetLost), carrier, panel)
		run = run[:0]
	}
	for i, m := range minutes {
		if i > 0 {
			prev := minutes[i-1].Start
			if missing := m.Start.Sub(prev) - time.Minute; missing >= time.Minute {
				flush()
				t.note(fmt.Sprintf("-- no minutes from %s to %s (%s): the agent was not running, the machine was off or the recorder was off --",
					stamp(prev.Add(time.Minute)), stamp(m.Start), human(missing)))
			}
		}
		if len(run) > 0 && keyOfMinute(run[0]) != keyOfMinute(m) {
			flush()
		}
		run = append(run, m)
	}
	flush()
	return t.lines()
}

// table aligns rows of cells in columns two spaces apart; note lines
// between them stay as they are and do not break the columns.
type table struct {
	rows  [][]string // a nil row is notes[i]
	notes []string
}

func (t *table) row(cells ...string) {
	t.rows = append(t.rows, cells)
	t.notes = append(t.notes, "")
}

func (t *table) note(s string) {
	t.rows = append(t.rows, nil)
	t.notes = append(t.notes, s)
}

func (t *table) lines() []string {
	var widths []int
	for _, cells := range t.rows {
		for i, c := range cells {
			if i >= len(widths) {
				widths = append(widths, 0)
			}
			widths[i] = max(widths[i], len(c))
		}
	}
	out := make([]string, 0, len(t.rows))
	for i, cells := range t.rows {
		if cells == nil {
			out = append(out, t.notes[i])
			continue
		}
		var b strings.Builder
		for j, c := range cells {
			b.WriteString(c)
			if j < len(cells)-1 {
				b.WriteString(strings.Repeat(" ", widths[j]-len(c)+2))
			}
		}
		out = append(out, b.String())
	}
	return out
}

func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

// bytesText is a byte count in KiB, MiB or GiB.
func bytesText(n uint64) string {
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.1fGiB", float64(n)/(1<<30))
	case n >= 1<<20:
		return fmt.Sprintf("%.1fMiB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1fKiB", float64(n)/(1<<10))
	}
	return fmt.Sprintf("%dB", n)
}

// oneDay: the window is within one UTC day, so times leave the date out.
func oneDay(w window) bool {
	return w.since.UTC().Truncate(24 * time.Hour).Equal(w.until.UTC().Truncate(24 * time.Hour))
}

// --- RECORDER ---

func (c *Checker) recorder(_ context.Context, w window) *result {
	if c.Recorder == nil {
		return unavailableResult("This agent has no connectivity recorder.")
	}
	samples, err := c.Recorder.Samples(w.since, w.until)
	if err != nil {
		return unavailableResult("The connectivity recorder's samples could not be read: " + err.Error())
	}
	measured := 0
	for _, s := range samples {
		if s.Mark == "" {
			measured++
		}
	}
	if measured == 0 {
		if on, _ := c.Recorder.Settings(); !on {
			return unavailableResult("The connectivity recorder has no samples in this window, and its 10 s samples are off on this node.")
		}
		return unavailableResult("The connectivity recorder has no samples in this window: it was not recording then (the agent was not running, the machine was off, or the window is older than the 3 days samples are kept).")
	}
	r := &result{}
	lines, gaps := foldSamples(samples, oneDay(w))
	var first, last time.Time
	for _, s := range samples {
		if s.Mark != "" {
			continue
		}
		if first.IsZero() {
			first = s.Time
		}
		last = s.Time
	}
	r.h("Connectivity samples (one every 10 s) from %s to %s: %d samples, the first at %s, the last at %s; %d gaps of more than 30 s without samples.",
		journalTime(w.since), journalTime(w.until), measured, journalTime(first), journalTime(last), gaps)
	if iface := c.Recorder.Interface(); iface != "" {
		r.h("Main interface now: %s.", iface)
	}
	r.h("Each sample pings the default gateway and 1.1.1.1 once (1 s timeout), reads the main interface's carrier, and notes whether the agent was connected to the panel. Runs of the same state are one line; rtt is the run's average. Some gateways never answer ping: compare with times the panel was connected.")
	r.body = lines
	return r
}

// sampleKey is what folds samples into one line.
type sampleKey struct {
	iface, gw, net, carrier string
	panel                   bool
}

type sampleRun struct {
	key           sampleKey
	from, to      time.Time
	n             int
	gwRTT, netRTT time.Duration
	gwOK, netOK   int
	gwWhy, netWhy string
}

// foldSamples writes samples and marks as lines: runs of the same state
// folded, marks as their own lines, and every pause of more than
// netwatch.Gap between two records as a gap line with what the record
// before it says about why. It returns the lines and how many gaps.
func foldSamples(samples []netwatch.Sample, sameDay bool) ([]string, int) {
	stamp := func(t time.Time) string {
		if sameDay {
			return t.UTC().Format("15:04:05")
		}
		return t.UTC().Format("01-02 15:04:05")
	}
	var (
		out      []string
		cur      *sampleRun
		prev     *netwatch.Sample
		gaps     int
		ifaceSet = map[string]bool{}
	)
	for _, s := range samples {
		if s.Mark == "" && s.Interface != "" {
			ifaceSet[s.Interface] = true
		}
	}
	// The interface is named only when it changed in the window.
	showIf := len(ifaceSet) > 1
	flush := func() {
		if cur == nil {
			return
		}
		span := stamp(cur.from)
		if cur.n > 1 {
			span += "-" + stamp(cur.to)
		}
		unit := "samples"
		if cur.n == 1 {
			unit = "sample"
		}
		parts := []string{
			"gateway " + probeText(cur.key.gw, cur.gwRTT, cur.gwOK, cur.gwWhy),
			"internet " + probeText(cur.key.net, cur.netRTT, cur.netOK, cur.netWhy),
			"carrier " + orUnknown(cur.key.carrier),
		}
		if cur.key.panel {
			parts = append(parts, "panel connected")
		} else {
			parts = append(parts, "panel disconnected")
		}
		if showIf {
			parts = append(parts, "interface "+orDash(cur.key.iface))
		}
		out = append(out, fmt.Sprintf("%s (%d %s) %s", span, cur.n, unit, strings.Join(parts, ", ")))
		cur = nil
	}
	for i := range samples {
		s := samples[i]
		if prev != nil && s.Time.Sub(prev.Time) > netwatch.Gap {
			flush()
			gaps++
			out = append(out, fmt.Sprintf("%s-%s no samples for %s (%s)", stamp(prev.Time), stamp(s.Time), human(s.Time.Sub(prev.Time)), gapCause(prev.Mark)))
		}
		prev = &samples[i]
		if s.Mark != "" {
			flush()
			out = append(out, stamp(s.Time)+" "+markText(s.Mark))
			continue
		}
		key := sampleKey{iface: s.Interface, gw: s.GwProbe.State, net: s.NetProbe.State, carrier: s.Carrier, panel: s.Panel}
		if cur != nil && cur.key != key {
			flush()
		}
		if cur == nil {
			cur = &sampleRun{key: key, from: s.Time}
		}
		cur.to = s.Time
		cur.n++
		if s.GwProbe.State == netwatch.ProbeOK {
			cur.gwRTT += s.GwProbe.RTT
			cur.gwOK++
		} else if cur.gwWhy == "" {
			cur.gwWhy = s.GwProbe.Why
		}
		if s.NetProbe.State == netwatch.ProbeOK {
			cur.netRTT += s.NetProbe.RTT
			cur.netOK++
		} else if cur.netWhy == "" {
			cur.netWhy = s.NetProbe.Why
		}
	}
	flush()
	return out, gaps
}

func probeText(state string, rtt time.Duration, ok int, why string) string {
	switch state {
	case netwatch.ProbeOK:
		return fmt.Sprintf("ok %s", rttText(rtt/time.Duration(max(ok, 1))))
	case "":
		return "unknown"
	}
	if why != "" {
		return state + " (" + why + ")"
	}
	return state
}

func rttText(d time.Duration) string {
	return fmt.Sprintf("%.1f ms", float64(d)/float64(time.Millisecond))
}

func orUnknown(s string) string {
	if s == "" {
		return "unknown"
	}
	return s
}

func markText(mark string) string {
	switch mark {
	case netwatch.MarkStart:
		return "recorder started"
	case netwatch.MarkStop:
		return "the agent stopped cleanly (a service stop, an update or a clean shutdown)"
	case netwatch.MarkOff:
		return "the recorder's samples were turned off"
	}
	return "mark " + mark
}

// gapCause says why there were no samples, from the record before the
// gap.
func gapCause(before string) string {
	switch before {
	case netwatch.MarkStop:
		return "the agent had stopped cleanly before it"
	case netwatch.MarkOff:
		return "the recorder's samples were off"
	}
	return "the agent was not running or the machine was off; no clean stop was recorded before it, as after a power cut, a crash or a hang"
}
