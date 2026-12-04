package netwatch

import (
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// Internet is the address every sample pings besides the gateway.
var Internet = netip.AddrFrom4([4]byte{1, 1, 1, 1})

// Options configure a Recorder. Dir is required; the rest have defaults.
type Options struct {
	// Dir holds the day files (<data dir>/netwatch).
	Dir string
	// Root is where /proc and /sys are; "" is "/".
	Root string
	// Pinger sends the probes; nil is an ICMPPinger.
	Pinger Pinger
	// Connected reports whether the agent is connected to the panel now;
	// nil is never.
	Connected func() bool
	Now       func() time.Time
	Logger    *slog.Logger
	// Interval between samples; 0 is SampleInterval.
	Interval time.Duration
}

// Recorder is the connectivity recorder. Run owns the files it writes;
// the reading methods are safe from any goroutine.
type Recorder struct {
	opts Options
	wake chan struct{}

	mu        sync.Mutex
	samplesOn bool
	minutesOn bool
	lastIface string

	// Owned by Run's goroutine.
	samples   dayLog
	minutes   dayLog
	agg       aggregator
	recording bool // samples part
	counting  bool // minutes part
	prunedDay string
	// lastProblem is the last problem logged, so a lasting one (a full
	// disk) is logged once, not every 10 s.
	lastProblem string
}

// New returns a stopped recorder: both parts off until SetSettings.
func New(opts Options) *Recorder {
	if opts.Pinger == nil {
		opts.Pinger = &ICMPPinger{}
	}
	if opts.Connected == nil {
		opts.Connected = func() bool { return false }
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Logger == nil {
		opts.Logger = slog.New(slog.DiscardHandler)
	}
	if opts.Interval <= 0 {
		opts.Interval = SampleInterval
	}
	return &Recorder{
		opts:    opts,
		wake:    make(chan struct{}, 1),
		samples: dayLog{dir: opts.Dir, prefix: samplesPrefix},
		minutes: dayLog{dir: opts.Dir, prefix: minutesPrefix},
	}
}

// SetSettings turns the two parts on or off (NodeSettings.connectivity
// samples and minutes); Run follows at once.
func (r *Recorder) SetSettings(samples, minutes bool) {
	r.mu.Lock()
	changed := r.samplesOn != samples || r.minutesOn != minutes
	r.samplesOn, r.minutesOn = samples, minutes
	r.mu.Unlock()
	if changed {
		select {
		case r.wake <- struct{}{}:
		default:
		}
	}
}

// Settings returns which parts are on.
func (r *Recorder) Settings() (samples, minutes bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.samplesOn, r.minutesOn
}

// Interface is the main interface now: the default route's, else the
// last one the recorder saw; "" when there is none.
func (r *Recorder) Interface() string {
	if route, err := DefaultRoute(r.opts.Root); err == nil {
		r.mu.Lock()
		r.lastIface = route.Interface
		r.mu.Unlock()
		return route.Interface
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.lastIface
}

// Samples reads the samples and marks with since <= time <= until.
func (r *Recorder) Samples(since, until time.Time) ([]Sample, error) {
	return readWindow(r.opts.Dir, samplesPrefix, since, until, func(s *Sample) time.Time { return s.Time })
}

// Minutes reads the minutes that start in [since, until], one per
// minute: an agent restart in the middle of a minute writes it twice, and
// the two parts are added up.
func (r *Recorder) Minutes(since, until time.Time) ([]Minute, error) {
	rows, err := readWindow(r.opts.Dir, minutesPrefix, since, until, func(m *Minute) time.Time { return m.Start })
	if err != nil {
		return nil, err
	}
	return mergeMinutes(rows), nil
}

// Run records while the settings say so, and prunes old files at start
// and once a day either way, until ctx ends. It always returns nil: a
// write that fails is logged and tried again at the next sample.
func (r *Recorder) Run(ctx context.Context) error {
	if err := ensureDir(r.opts.Dir); err != nil {
		r.problem("making the connectivity recorder's folder", err)
	}
	t := time.NewTicker(r.opts.Interval)
	defer t.Stop()
	defer r.halt(MarkStop)
	due := true
	for {
		r.pruneDaily()
		if r.follow() || due {
			r.sample(ctx)
		}
		due = false
		select {
		case <-ctx.Done():
			return nil
		case <-r.wake:
		case <-t.C:
			due = true
		}
	}
}

// follow brings the open parts in line with the settings and reports
// whether a part was just turned on (sample now).
func (r *Recorder) follow() bool {
	samples, minutes := r.Settings()
	started := false
	if samples && !r.recording {
		r.recording, started = true, true
		r.mark(MarkStart)
	}
	if !samples && r.recording {
		r.mark(MarkOff)
		r.recording = false
		r.samples.close()
	}
	if minutes && !r.counting {
		r.counting, started = true, true
	}
	if !minutes && r.counting {
		r.writeMinute(r.agg.flush())
		r.counting = false
		r.minutes.close()
	}
	return started
}

// halt closes both parts when the agent stops: the minute in progress is
// written, the samples get mark.
func (r *Recorder) halt(mark string) {
	if r.counting {
		r.writeMinute(r.agg.flush())
		r.counting = false
	}
	if r.recording {
		r.mark(mark)
		r.recording = false
	}
	r.samples.close()
	r.minutes.close()
}

func (r *Recorder) mark(mark string) {
	now := r.opts.Now().UTC()
	if err := r.samples.append(now, Sample{Time: now, Mark: mark}); err != nil {
		r.problem("writing the connectivity recorder's samples", err)
	}
}

func (r *Recorder) writeMinute(m *Minute) {
	if m == nil {
		return
	}
	if err := r.minutes.append(m.Start, m); err != nil {
		r.problem("writing the connectivity recorder's minutes", err)
	}
}

// sample takes one sample when a part is on and writes it.
func (r *Recorder) sample(ctx context.Context) {
	if !r.recording && !r.counting {
		return
	}
	s := r.measure(ctx)
	if ctx.Err() != nil {
		// Probes cut short by the shutdown say nothing about the network.
		return
	}
	if r.recording {
		if err := r.samples.append(s.Time, s); err != nil {
			r.problem("writing the connectivity recorder's samples", err)
		} else {
			r.lastProblem = ""
		}
	}
	if r.counting {
		r.writeMinute(r.agg.add(s))
	}
}

// measure reads the link and runs both probes at once.
func (r *Recorder) measure(ctx context.Context) Sample {
	s := Sample{Time: r.opts.Now().UTC()}
	route, err := DefaultRoute(r.opts.Root)
	r.mu.Lock()
	if err == nil {
		r.lastIface = route.Interface
	}
	s.Interface = r.lastIface
	r.mu.Unlock()

	var wg sync.WaitGroup
	switch {
	case errors.Is(err, ErrNoDefaultRoute):
		s.GwProbe = Probe{State: ProbeLost, Why: "no default route"}
	case err != nil:
		s.GwProbe = Probe{State: ProbeUnavailable, Why: "the routing table could not be read"}
	case !route.Gateway.IsValid():
		s.GwProbe = Probe{State: ProbeUnavailable, Why: "the default route has no gateway"}
	default:
		s.Gateway = route.Gateway.String()
		wg.Go(func() { s.GwProbe = r.probe(ctx, route.Gateway) })
	}
	wg.Go(func() { s.NetProbe = r.probe(ctx, Internet) })
	if s.Interface != "" {
		st := readLink(r.opts.Root, s.Interface)
		s.Carrier, s.OperState, s.Counters = st.carrier, st.oper, st.counters
	}
	wg.Wait()
	s.Panel = r.opts.Connected()
	return s
}

func (r *Recorder) probe(ctx context.Context, addr netip.Addr) Probe {
	rtt, err := r.opts.Pinger.Ping(ctx, addr, ProbeTimeout)
	switch {
	case err == nil:
		return Probe{State: ProbeOK, RTT: rtt}
	case errors.Is(err, ErrUnavailable):
		return Probe{State: ProbeUnavailable, Why: "no ICMP socket"}
	case errors.Is(err, ErrLost):
		// "no answer: network is unreachable" keeps the cause only.
		why := strings.TrimPrefix(strings.TrimPrefix(err.Error(), ErrLost.Error()), ": ")
		return Probe{State: ProbeLost, Why: why}
	default:
		return Probe{State: ProbeUnavailable, Why: err.Error()}
	}
}

// problem logs msg and err once while they stay the same.
func (r *Recorder) problem(msg string, err error) {
	text := msg + ": " + err.Error()
	if text == r.lastProblem {
		return
	}
	r.lastProblem = text
	r.opts.Logger.Warn(msg, "err", err)
}

// pruneDaily removes old day files at the first call and when the UTC day
// changed since the last one.
func (r *Recorder) pruneDaily() {
	now := r.opts.Now()
	day := now.UTC().Format(dayLayout)
	if day == r.prunedDay {
		return
	}
	r.prunedDay = day
	if err := errors.Join(
		prune(r.opts.Dir, samplesPrefix, SampleKeepDays, now),
		prune(r.opts.Dir, minutesPrefix, MinuteKeepDays, now),
	); err != nil {
		r.problem("removing old connectivity recorder files", err)
	}
}
