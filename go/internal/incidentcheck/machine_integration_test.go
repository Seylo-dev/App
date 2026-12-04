//go:build integration

package incidentcheck

import (
	"context"
	"os"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/netwatch"
	"github.com/seylo-dev/app/go/internal/systemd"
)

// TestMachineChecks runs every check against the test VM's real tools,
// journal, /proc and /sys (scripts/dev/vm-gotest.sh ./internal/incidentcheck
// -run TestMachine -v): none may fail, and the ones every Linux machine can
// answer must answer. The outputs are logged to read them by eye.
func TestMachineChecks(t *testing.T) {
	if os.Getenv("SEYLO_IT") != "1" {
		t.Skip("runs inside the test VM: scripts/dev/vm-gotest.sh ./internal/incidentcheck -run TestMachine -v")
	}
	rec := netwatch.New(netwatch.Options{Dir: t.TempDir(), Connected: func() bool { return true }, Interval: time.Second})
	rec.SetSettings(true, true)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- rec.Run(ctx) }()
	// A few samples, so RECORDER has something to read.
	time.Sleep(5 * time.Second)
	cancel()
	<-done

	checker := &Checker{Journal: systemd.NewUnits(), Recorder: rec}
	now := time.Now()
	window := func(req *agentv1.IncidentCheckRequest) *agentv1.IncidentCheckRequest {
		req.Since = timestamppb.New(now.Add(-2 * time.Hour))
		req.Until = timestamppb.New(now)
		return req
	}
	// Every Linux machine with systemd can answer these.
	mustAnswer := map[agentv1.IncidentCheckKind]bool{
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UPTIME:        true,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_KERNEL_LOG:    true,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_OOM:           true,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_LINK:          true,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_NIC_COUNTERS:  true,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_RECORDER:      true,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_SYSTEM_ERRORS: true,
	}
	for kind := range agentv1.IncidentCheckKind_name {
		check := agentv1.IncidentCheckKind(kind)
		if check == agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UNSPECIFIED {
			continue
		}
		t.Run(check.String(), func(t *testing.T) {
			res, err := checker.Check(context.Background(), window(&agentv1.IncidentCheckRequest{Check: check}))
			if err != nil {
				t.Fatalf("Check: %v", err)
			}
			t.Logf("unavailable=%v truncated=%v minutes=%d\n%s", res.GetUnavailable(), res.GetTruncated(), len(res.GetMinutes()), res.GetOutput())
			if mustAnswer[check] && res.GetUnavailable() {
				t.Errorf("unavailable on a Linux machine: %s", res.GetOutput())
			}
			if res.GetOutput() == "" {
				t.Error("no output: even an unavailable check says why")
			}
		})
	}

	t.Run("ProbeHost", func(t *testing.T) {
		route, err := netwatch.DefaultRoute("")
		if err != nil || !route.Gateway.IsValid() {
			t.Skipf("no IPv4 default gateway: %v", err)
		}
		res, err := checker.Probe(context.Background(), &agentv1.ProbeHostRequest{Address: route.Gateway.String(), TcpPorts: []uint32{22, 443}})
		if err != nil {
			t.Fatalf("Probe: %v", err)
		}
		t.Logf("%v", res)
		if !res.GetSameSubnet() {
			t.Error("the default gateway is not on a local subnet")
		}
		if res.GetPingSent() == 0 && res.GetPingError() == "" {
			t.Error("no ping sent and no reason given")
		}
	})
}
