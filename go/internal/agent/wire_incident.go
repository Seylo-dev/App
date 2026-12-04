package agent

// Incident wiring (0.2.27, incident.proto): the connectivity recorder
// (netwatch) as a component that follows NodeSettings.connectivity, and
// the IncidentCheck and ProbeHost handlers (incidentcheck), which together
// advertise node.incident-checks.v1 and node.probe-host.v1.

import (
	"context"
	"log/slog"
	"path/filepath"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/incidentcheck"
	"github.com/seylo-dev/app/go/internal/netwatch"
	"github.com/seylo-dev/app/go/internal/rpc"
	"github.com/seylo-dev/app/go/internal/systemd"
)

// netwatchDir is where the recorder keeps its day files.
func netwatchDir(d *Deps) string { return filepath.Join(d.Layout.Root(), "netwatch") }

// wireIncident runs the recorder and registers the two handlers.
func wireIncident(reg *Registry, d *Deps) error {
	log := d.Logger
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	pinger := &netwatch.ICMPPinger{}
	rec := netwatch.New(netwatch.Options{
		Dir:       netwatchDir(d),
		Pinger:    pinger,
		Connected: panelConnected(d),
		Logger:    log.With("component", "netwatch"),
	})
	follow := func(s *agentv1.NodeSettings) {
		c := s.GetConnectivity()
		rec.SetSettings(c.GetSamples(), c.GetMinutes())
	}
	follow(feedSettings(d))
	if d.Feed != nil {
		d.Feed.Subscribe(func(s *agentv1.DesiredState) { follow(s.GetSettings()) })
	}
	d.Components.Add("netwatch", rec.Run)

	checker := &incidentcheck.Checker{
		Journal:  systemd.NewUnits(),
		Recorder: rec,
		Pinger:   pinger,
	}
	registerIncident(reg, checker)
	return nil
}

// registerIncident registers IncidentCheck and ProbeHost on checker.
func registerIncident(reg *Registry, checker *incidentcheck.Checker) {
	rpc.HandleUnary(reg, "IncidentCheck", func(ctx context.Context, req *agentv1.IncidentCheckRequest) (*agentv1.IncidentCheckResponse, error) {
		return checker.Check(ctx, req)
	})
	rpc.HandleUnary(reg, "ProbeHost", func(ctx context.Context, req *agentv1.ProbeHostRequest) (*agentv1.ProbeHostResponse, error) {
		return checker.Probe(ctx, req)
	})
}

// panelConnected reports whether the agent has a panel session right now:
// the link the agent serves on (rpc.Link) is set from the accepted
// handshake until the session ends.
func panelConnected(d *Deps) func() bool {
	link, ok := d.PanelPeer.(interface{ Current() rpc.Connected })
	if !ok {
		return func() bool { return false }
	}
	return func() bool { return link.Current() != nil }
}
