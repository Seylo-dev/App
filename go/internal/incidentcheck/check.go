package incidentcheck

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os/exec"
	"strings"
	"time"
	"unicode/utf8"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/netwatch"
	"github.com/seylo-dev/app/go/internal/rpc"
	"github.com/seylo-dev/app/go/internal/systemd"
	"github.com/seylo-dev/app/go/internal/troubleshoot"
)

// Limits of IncidentCheck.
const (
	// MaxOutput bounds IncidentCheckResponse.output.
	MaxOutput = 64 << 10
	// DefaultWindow is the window when the request leaves since out.
	DefaultWindow = time.Hour
	// MaxWindow is the longest window a request may ask for.
	MaxWindow = 7 * 24 * time.Hour
	// MaxMinutes bounds IncidentCheckResponse.minutes (7 days).
	MaxMinutes = 10080
)

// JournalReader reads a unit's journal (systemd.Units).
type JournalReader interface {
	Journal(ctx context.Context, unit string, opts systemd.JournalOptions) ([]systemd.JournalEntry, error)
}

// Recorder is the reading side of the connectivity recorder
// (netwatch.Recorder).
type Recorder interface {
	Samples(since, until time.Time) ([]netwatch.Sample, error)
	Minutes(since, until time.Time) ([]netwatch.Minute, error)
	Settings() (samples, minutes bool)
	Interface() string
}

// Checker runs the incident checks and ProbeHost. The zero value works on
// the real machine without the recorder and the agent's journal; the
// fields let tests replace the machine.
type Checker struct {
	// Root is where /proc, /sys, /var and /dev are; "" is "/".
	Root string
	// Run runs commands; nil is ExecRunner.
	Run Runner
	// LookPath reports whether a command is installed; nil looks in PATH.
	LookPath func(name string) bool
	// Journal reads the agent's journal (AGENT_LOG); nil: unavailable.
	Journal JournalReader
	// Recorder is the connectivity recorder (TRAFFIC, RECORDER, and the
	// main interface); nil: those two are unavailable.
	Recorder Recorder
	Now      func() time.Time
	// Local is the zone apt and unattended-upgrades write their times in;
	// nil is time.Local.
	Local *time.Location
	// Pinger pings for ProbeHost; nil is a netwatch.ICMPPinger.
	Pinger netwatch.Pinger
	// LocalPrefixes lists this node's interface subnets (ProbeHost
	// same_subnet); nil reads the interfaces.
	LocalPrefixes func() ([]netip.Prefix, error)
	// Dial connects for ProbeHost's TCP probes; nil is net.Dialer.
	Dial func(ctx context.Context, network, address string) (net.Conn, error)
}

// window is the time range a check reads, in UTC.
type window struct {
	since, until time.Time
}

// result is what a check found. head lines always stay; when the output
// is too long the oldest body lines go.
type result struct {
	head        []string
	body        []string
	unavailable bool
	minutes     []*agentv1.TrafficMinute
}

func (r *result) h(format string, args ...any) { r.head = append(r.head, fmt.Sprintf(format, args...)) }

func (r *result) line(s string) { r.body = append(r.body, cutLine(s)) }

// section starts a command's output in the body: a blank line, then the
// command or title.
func (r *result) section(title string) {
	if len(r.body) > 0 || len(r.head) > 0 {
		r.body = append(r.body, "")
	}
	r.body = append(r.body, title)
}

// unavailableResult is a check that cannot run here, with why.
func unavailableResult(why string) *result {
	return &result{head: []string{why}, unavailable: true}
}

type checkFunc func(c *Checker, ctx context.Context, w window) *result

var checks = map[agentv1.IncidentCheckKind]checkFunc{
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UPTIME:        (*Checker).uptime,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_PREVIOUS_BOOT: (*Checker).previousBoot,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_KERNEL_LOG:    (*Checker).kernelLog,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_OOM:           (*Checker).oom,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_LINK:          (*Checker).link,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_NIC_COUNTERS:  (*Checker).nicCounters,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_TRAFFIC:       (*Checker).traffic,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_RECORDER:      (*Checker).recorder,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_SERVICES:      (*Checker).services,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_LOGINS:        (*Checker).logins,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UPDATES:       (*Checker).updates,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_BMC:           (*Checker).bmc,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_CRASH_DUMPS:   (*Checker).crashDumps,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_SYSTEM_ERRORS: (*Checker).systemErrors,
	agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_AGENT_LOG:     (*Checker).agentLog,
}

// Check runs one check (IncidentCheck). A bad window or an unknown check
// is INVALID_ARGUMENT; a check that cannot run here answers unavailable.
func (c *Checker) Check(ctx context.Context, req *agentv1.IncidentCheckRequest) (*agentv1.IncidentCheckResponse, error) {
	w, err := c.window(req)
	if err != nil {
		return nil, err
	}
	if req.GetCheck() == agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UNSPECIFIED {
		return nil, rpc.NewError(agentv1.StatusCode_STATUS_CODE_INVALID_ARGUMENT, "check is required")
	}
	fn, ok := checks[req.GetCheck()]
	if !ok {
		return nil, rpc.NewError(agentv1.StatusCode_STATUS_CODE_INVALID_ARGUMENT, fmt.Sprintf("unknown check %d", int32(req.GetCheck())))
	}
	r := fn(c, ctx, w)
	opts := troubleshoot.RedactOptions{Emails: true, IPs: req.GetRedactIps()}
	head := clean(troubleshoot.Redact(strings.Join(r.head, "\n"), opts))
	body := clean(troubleshoot.Redact(strings.Join(r.body, "\n"), opts))
	out, truncated := capOutput(head, body)
	return &agentv1.IncidentCheckResponse{Output: out, Truncated: truncated, Unavailable: r.unavailable, Minutes: r.minutes}, nil
}

// window reads the request's window: since and until default to the last
// hour (since to an hour before until), until may not be before since,
// and the window is at most MaxWindow.
func (c *Checker) window(req *agentv1.IncidentCheckRequest) (window, error) {
	invalid := func(msg string) error {
		return rpc.NewError(agentv1.StatusCode_STATUS_CODE_INVALID_ARGUMENT, msg)
	}
	until := c.now()
	if u := req.GetUntil(); u != nil {
		if err := u.CheckValid(); err != nil {
			return window{}, invalid("until is not a valid time")
		}
		until = u.AsTime()
	}
	since := until.Add(-DefaultWindow)
	if s := req.GetSince(); s != nil {
		if err := s.CheckValid(); err != nil {
			return window{}, invalid("since is not a valid time")
		}
		since = s.AsTime()
	}
	if until.Before(since) {
		return window{}, invalid("until is before since")
	}
	if until.Sub(since) > MaxWindow {
		return window{}, invalid("the window is longer than 7 days")
	}
	return window{since: since.UTC(), until: until.UTC()}, nil
}

// clean makes text valid UTF-8 (a proto string must be).
func clean(s string) string { return strings.ToValidUTF8(s, "�") }

// capOutput joins head and body within MaxOutput. When they do not fit,
// the body's oldest lines go and a line says so.
func capOutput(head, body string) (string, bool) {
	sep := ""
	if head != "" && body != "" {
		sep = "\n"
	}
	if len(head)+len(sep)+len(body) <= MaxOutput {
		return head + sep + body, false
	}
	if len(head) > MaxOutput/4 {
		// Not expected: heads are a few short lines. Cut it like a body.
		body, head, sep = head+sep+body, "", ""
	}
	const note = "[output cut: the oldest lines were left out to stay within 64 KiB]\n"
	room := MaxOutput - len(head) - len(sep) - len(note)
	tail := body[len(body)-room:]
	if i := strings.IndexByte(tail, '\n'); i >= 0 {
		tail = tail[i+1:]
	} else {
		for len(tail) > 0 && !utf8.RuneStart(tail[0]) {
			tail = tail[1:]
		}
	}
	return head + sep + note + tail, true
}

func (c *Checker) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

func (c *Checker) run(ctx context.Context, line func(string), name string, args ...string) error {
	if c.Run != nil {
		return c.Run(ctx, line, name, args...)
	}
	return ExecRunner(ctx, line, name, args...)
}

func (c *Checker) has(name string) bool {
	if c.LookPath != nil {
		return c.LookPath(name)
	}
	_, err := exec.LookPath(name)
	return err == nil
}

func (c *Checker) local() *time.Location {
	if c.Local != nil {
		return c.Local
	}
	return time.Local
}

// iface is the main interface: the recorder's (the default route's, else
// the last it saw), else the default route's.
func (c *Checker) iface() string {
	if c.Recorder != nil {
		if name := c.Recorder.Interface(); netwatch.ValidInterface(name) {
			return name
		}
	}
	route, err := netwatch.DefaultRoute(c.Root)
	if err != nil {
		return ""
	}
	return route.Interface
}

// missing says a tool is not installed, as an unavailable result.
func missing(tool, what string) *result {
	return unavailableResult(fmt.Sprintf("%s is not installed on this node, so %s cannot be read.", tool, what))
}

// commandLine shows a command as the output's section title.
func commandLine(name string, args ...string) string {
	return "$ " + strings.Join(append([]string{name}, args...), " ")
}

// errorText is a command's failure for the output.
func errorText(err error) string {
	if errors.Is(err, exec.ErrNotFound) {
		return "(not installed)"
	}
	return "(failed: " + err.Error() + ")"
}
