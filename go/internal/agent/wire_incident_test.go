package agent

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/rpc"
	"github.com/seylo-dev/app/go/internal/rpc/rpctest"
)

func TestIncidentWiring(t *testing.T) {
	t.Setenv(updatePublicKeyEnv, testReleaseKey)
	d, _ := newTestDeps(t)
	reg, err := Wire(d)
	if err != nil {
		t.Fatal(err)
	}
	caps := reg.Capabilities()
	for _, c := range []string{"node.incident-checks.v1", "node.probe-host.v1"} {
		if !slices.Contains(caps, c) || !slices.Contains(d.Facts.Get().GetCapabilities(), c) {
			t.Errorf("capability %s not advertised: %v", c, caps)
		}
	}
	if !slices.ContainsFunc(d.Components.List(), func(c Component) bool { return c.Name == "netwatch" }) {
		t.Error("no netwatch component")
	}
	panel := rpctest.NewPeer(t, reg)
	ctx := context.Background()
	recorder := func() *agentv1.IncidentCheckResponse {
		t.Helper()
		var res agentv1.IncidentCheckResponse
		if err := panel.Call(ctx, "IncidentCheck", &agentv1.IncidentCheckRequest{Check: agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_RECORDER}, &res); err != nil {
			t.Fatal(err)
		}
		return &res
	}

	// Unset settings: the recorder is off.
	if res := recorder(); !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "samples are off") {
		t.Fatalf("off = %q", res.GetOutput())
	}
	// The recorder follows NodeSettings.connectivity.
	d.Feed.Publish(&agentv1.DesiredState{Revision: 1, Settings: &agentv1.NodeSettings{Connectivity: &agentv1.ConnectivityRecorder{Samples: true, Minutes: true}}})
	if res := recorder(); !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "it was not recording then") {
		t.Fatalf("on = %q", res.GetOutput())
	}
	d.Feed.Publish(&agentv1.DesiredState{Revision: 2, Settings: &agentv1.NodeSettings{}})
	if res := recorder(); !strings.Contains(res.GetOutput(), "samples are off") {
		t.Fatalf("off again = %q", res.GetOutput())
	}

	err = panel.Call(ctx, "IncidentCheck", &agentv1.IncidentCheckRequest{
		Check: agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_KERNEL_LOG,
		Since: timestamppb.New(time.Now().Add(-8 * 24 * time.Hour)),
	}, &agentv1.IncidentCheckResponse{})
	if s := rpc.StatusOf(err); s.GetCode() != agentv1.StatusCode_STATUS_CODE_INVALID_ARGUMENT {
		t.Fatalf("8-day window = %v", s)
	}
	err = panel.Call(ctx, "ProbeHost", &agentv1.ProbeHostRequest{Address: "localhost"}, &agentv1.ProbeHostResponse{})
	if s := rpc.StatusOf(err); s.GetCode() != agentv1.StatusCode_STATUS_CODE_INVALID_ARGUMENT {
		t.Fatalf("ProbeHost localhost = %v", s)
	}
}

// fakeSession stands in for a session on the link.
type fakeSession struct {
	rpc.Peer
	rpc.Emitter
}

func TestPanelConnected(t *testing.T) {
	d, _ := newTestDeps(t)
	connected := panelConnected(d)
	if connected() {
		t.Fatal("connected without a session")
	}
	link := d.PanelPeer.(*rpc.Link)
	s := &fakeSession{}
	link.Set(s)
	if !connected() {
		t.Fatal("not connected with a session")
	}
	link.Clear(s)
	if connected() {
		t.Fatal("connected after the session ended")
	}
	d.PanelPeer = nil
	if panelConnected(d)() {
		t.Fatal("connected without a link")
	}
}
