package netwatch

import "time"

// Timing and retention.
const (
	// SampleInterval is how often the recorder takes a sample.
	SampleInterval = 10 * time.Second
	// ProbeTimeout bounds each ICMP echo of a sample.
	ProbeTimeout = time.Second
	// Gap is the longest pause between two samples that still counts as
	// recording without a break: longer means the agent was not running,
	// the machine was off or the recorder was off. Counter deltas are not
	// taken across a gap.
	Gap = 30 * time.Second
	// SampleKeepDays and MinuteKeepDays: a day file goes once its UTC day
	// is more than this many days before today's.
	SampleKeepDays = 3
	MinuteKeepDays = 14
)

// Probe states.
const (
	ProbeOK   = "ok"
	ProbeLost = "lost"
	// ProbeUnavailable: no probe went out (no ICMP socket, or a default
	// route without a gateway). Not counted as sent or lost.
	ProbeUnavailable = "unavailable"
)

// Carrier states.
const (
	CarrierUp   = "up"
	CarrierDown = "down"
)

// Marks: records in the samples file that are not measurements.
const (
	// MarkStart: recording began (the agent started, or the setting
	// turned the samples on).
	MarkStart = "start"
	// MarkStop: the agent stopped cleanly (a service stop, an update, a
	// clean shutdown).
	MarkStop = "stop"
	// MarkOff: the setting turned the samples off.
	MarkOff = "off"
)

// Probe is one ICMP echo of a sample.
type Probe struct {
	State string        `json:"s"`
	RTT   time.Duration `json:"rtt,omitempty"`
	// Why says why the probe was lost or unavailable, when known ("no
	// default route", "network is unreachable").
	Why string `json:"why,omitempty"`
}

// Counters are an interface's statistics: raw values in a Sample, deltas
// in a Minute.
type Counters struct {
	RxBytes   uint64 `json:"rxb"`
	TxBytes   uint64 `json:"txb"`
	RxPackets uint64 `json:"rxp"`
	TxPackets uint64 `json:"txp"`
	RxErrors  uint64 `json:"rxe"`
	RxDropped uint64 `json:"rxd"`
}

// Sample is one line of a samples file: a measurement, or a mark (Mark
// set, only Time besides it).
type Sample struct {
	Time time.Time `json:"t"`
	Mark string    `json:"mark,omitempty"`
	// Interface is the main interface: the default route's, else the last
	// one seen. Empty when none was ever seen.
	Interface string `json:"if,omitempty"`
	// Carrier is CarrierUp, CarrierDown or empty (unknown).
	Carrier   string `json:"carrier,omitempty"`
	OperState string `json:"oper,omitempty"`
	// Counters is nil when sysfs could not be read.
	Counters *Counters `json:"c,omitempty"`
	// Gateway is the default gateway's address, empty without one.
	Gateway  string `json:"gw,omitempty"`
	GwProbe  Probe  `json:"gwp"`
	NetProbe Probe  `json:"netp"`
	// Panel: the agent was connected to the panel.
	Panel bool `json:"panel"`
}

// Minute is one line of a minutes file: a minute's samples folded.
type Minute struct {
	// Start is the minute (UTC, whole minute).
	Start     time.Time `json:"t"`
	Interface string    `json:"if,omitempty"`
	// Samples is how many samples the minute had (6 when the recorder ran
	// all of it).
	Samples int `json:"n"`
	// Counters are deltas: a counter that went down (a reset or a wrap)
	// counts its new value.
	Counters
	// ProbesSent counts samples whose probes went out (each sends one to
	// the gateway and one to 1.1.1.1); GatewayLost and InternetLost count
	// the ones without an answer.
	ProbesSent   uint32 `json:"sent"`
	GatewayLost  uint32 `json:"gwlost"`
	InternetLost uint32 `json:"netlost"`
	// CarrierDown: the link had no carrier at some sample.
	CarrierDown bool `json:"carrierdown,omitempty"`
	// PanelConnected: connected to the panel at the minute's last sample.
	PanelConnected bool `json:"panel"`
}

// aggregator folds samples into minutes. The recorder's goroutine owns it.
type aggregator struct {
	prev *Sample
	cur  *Minute
}

// add folds s in and returns the minute s closed, if any.
func (a *aggregator) add(s Sample) *Minute {
	start := s.Time.UTC().Truncate(time.Minute)
	var done *Minute
	if a.cur != nil && !a.cur.Start.Equal(start) {
		done, a.cur = a.cur, nil
	}
	if a.cur == nil {
		a.cur = &Minute{Start: start}
	}
	m := a.cur
	m.Samples++
	if s.Interface != "" {
		m.Interface = s.Interface
	}
	if p := a.prev; p != nil && p.Counters != nil && s.Counters != nil && p.Interface == s.Interface &&
		s.Time.After(p.Time) && s.Time.Sub(p.Time) <= Gap {
		m.RxBytes += delta(p.Counters.RxBytes, s.Counters.RxBytes)
		m.TxBytes += delta(p.Counters.TxBytes, s.Counters.TxBytes)
		m.RxPackets += delta(p.Counters.RxPackets, s.Counters.RxPackets)
		m.TxPackets += delta(p.Counters.TxPackets, s.Counters.TxPackets)
		m.RxErrors += delta(p.Counters.RxErrors, s.Counters.RxErrors)
		m.RxDropped += delta(p.Counters.RxDropped, s.Counters.RxDropped)
	}
	if s.NetProbe.State != ProbeUnavailable && s.NetProbe.State != "" {
		m.ProbesSent++
		if s.GwProbe.State == ProbeLost {
			m.GatewayLost++
		}
		if s.NetProbe.State == ProbeLost {
			m.InternetLost++
		}
	}
	if s.Carrier == CarrierDown {
		m.CarrierDown = true
	}
	m.PanelConnected = s.Panel
	a.prev = &s
	return done
}

// flush returns the minute in progress and starts over; nil when there is
// none. The previous sample stays for the next delta.
func (a *aggregator) flush() *Minute {
	m := a.cur
	a.cur = nil
	return m
}

// delta is how much a counter grew from prev to cur. A counter that went
// down was reset or wrapped: its new value is what it counted since.
func delta(prev, cur uint64) uint64 {
	if cur < prev {
		return cur
	}
	return cur - prev
}

// mergeMinutes adds up rows of the same minute (in time order) into one.
// The later row's interface and panel state win.
func mergeMinutes(rows []Minute) []Minute {
	out := rows[:0:0]
	for _, m := range rows {
		n := len(out)
		if n == 0 || !out[n-1].Start.Equal(m.Start) {
			out = append(out, m)
			continue
		}
		p := &out[n-1]
		p.Samples += m.Samples
		p.RxBytes += m.RxBytes
		p.TxBytes += m.TxBytes
		p.RxPackets += m.RxPackets
		p.TxPackets += m.TxPackets
		p.RxErrors += m.RxErrors
		p.RxDropped += m.RxDropped
		p.ProbesSent += m.ProbesSent
		p.GatewayLost += m.GatewayLost
		p.InternetLost += m.InternetLost
		p.CarrierDown = p.CarrierDown || m.CarrierDown
		p.PanelConnected = m.PanelConnected
		if m.Interface != "" {
			p.Interface = m.Interface
		}
	}
	return out
}
