package reconcile

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/types/known/durationpb"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/docker"
	"github.com/seylo-dev/app/go/internal/docker/dockertest"
	"github.com/seylo-dev/app/go/internal/health"
)

// noNetSpec is a worker without a network: no ports, no routes, no
// health check of its own, a volume of another service to trade files.
func noNetSpec(id string, gen uint64, image string) *agentv1.ServiceSpec {
	return &agentv1.ServiceSpec{
		Id: id, ProjectId: "p1", Name: "signer", Kind: agentv1.ServiceKind_SERVICE_KIND_APP, Generation: gen,
		Image:     &agentv1.ImageRef{Reference: image},
		Container: &agentv1.ContainerConfig{Command: []string{"sign-worker"}, Network: agentv1.NetworkMode_NETWORK_MODE_NONE},
		Env:       []*agentv1.EnvVar{{Name: "QUEUE", Value: "/jobs"}},
		Volumes:   []*agentv1.VolumeMount{{Name: "jobs", ContainerPath: "/jobs", OwnerServiceId: "web"}},
		CrashPolicy: &agentv1.CrashPolicy{
			Restart: true, StopAfterCrashes: 3, RestartDelay: durationpb.New(30 * time.Millisecond),
		},
		Deploy: &agentv1.DeployStrategy{HealthTimeout: durationpb.New(2 * time.Second)},
	}
}

func commandProbe(cmd ...string) *agentv1.HealthCheck {
	return &agentv1.HealthCheck{Probe: &agentv1.HealthCheck_Command{Command: &agentv1.CommandProbe{Command: cmd}}}
}

// netCall is one ConnectNetwork or DisconnectNetwork call.
type netCall struct {
	op, network, container string
}

// netSpy records every network attach and detach the runtime asks for.
type netSpy struct {
	*dockertest.Fake
	mu    sync.Mutex
	calls []netCall
}

func (s *netSpy) ConnectNetwork(ctx context.Context, network, id string, aliases []string) error {
	s.mu.Lock()
	s.calls = append(s.calls, netCall{"connect", network, id})
	s.mu.Unlock()
	return s.Fake.ConnectNetwork(ctx, network, id, aliases)
}

func (s *netSpy) DisconnectNetwork(ctx context.Context, network, id string) error {
	s.mu.Lock()
	s.calls = append(s.calls, netCall{"disconnect", network, id})
	s.mu.Unlock()
	return s.Fake.DisconnectNetwork(ctx, network, id)
}

func (s *netSpy) list() []netCall {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.calls)
}

// touching returns the calls that name a container of service (by id or
// name), whatever the network.
func (s *netSpy) touching(h *harness, service string) []netCall {
	mine := map[string]bool{}
	for _, c := range h.eng.Containers() {
		if c.Spec.Labels[docker.LabelService] == service {
			mine[c.ID], mine[c.Spec.Name] = true, true
		}
	}
	var out []netCall
	for _, c := range s.list() {
		if mine[c.container] {
			out = append(out, c)
		}
	}
	return out
}

// newNoNetHarness runs the real prober (over the fake's exec) and records
// network calls: no probe or a command probe never needs an address.
func newNoNetHarness(t *testing.T) (*harness, *netSpy) {
	t.Helper()
	var spy *netSpy
	h := newHarnessEngine(t, nil, func(f *dockertest.Fake) docker.Engine {
		spy = &netSpy{Fake: f}
		return spy
	})
	h.stop()
	p := health.NewProber(health.ExecFunc(func(ctx context.Context, id string, cmd []string, max int) (int, []byte, error) {
		r, err := h.eng.ExecRun(ctx, id, cmd, max)
		return r.ExitCode, r.Output, err
	}))
	p.PollEvery = 5 * time.Millisecond
	h.probe = p
	h.start()
	return h, spy
}

// assertNoNetwork checks one container of a service without a network.
func assertNoNetwork(t *testing.T, h *harness, name string) {
	t.Helper()
	c, ok := h.eng.Get(name)
	if !ok {
		t.Fatalf("no container %s", name)
	}
	if c.Spec.Network != docker.NoNetwork || len(c.Spec.Aliases) != 0 || len(c.Spec.Publish) != 0 {
		t.Fatalf("%s: network %q aliases %v publish %v", name, c.Spec.Network, c.Spec.Aliases, c.Spec.Publish)
	}
	if got := networksOf(h, name); !slices.Equal(got, []string{docker.NoNetwork}) {
		t.Fatalf("%s: networks %v", name, got)
	}
	if len(c.Spec.DNS.Servers) != 0 || docker.UsesDNSCache(c.Spec.Labels) {
		t.Fatalf("%s: DNS %v labels %v", name, c.Spec.DNS, c.Spec.Labels)
	}
}

// A service without a network deploys and rolls to a new generation with
// no address at all: health is a command run inside the container, or
// just the process running when it sets no check (it has no ports). Its
// containers are created on network none, without aliases or the node's
// DNS cache, nothing attaches them anywhere, and no project network is
// made for them.
func TestNoNetworkServiceRollsOut(t *testing.T) {
	for _, c := range []struct {
		name  string
		check *agentv1.HealthCheck
	}{
		{"command probe", commandProbe("test", "-f", "/tmp/ready")},
		{"no probe", nil},
		{"image HEALTHCHECK", &agentv1.HealthCheck{Probe: &agentv1.HealthCheck_Image{Image: &agentv1.ImageProbe{}}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			h, spy := newNoNetHarness(t)
			// The node's DNS cache is on and proven: still none for these.
			dns := &switchableDNS{on: true}
			h.stop()
			h.dns = dns.source
			h.start()
			var mu sync.Mutex
			execs := map[string]int{}
			h.eng.ExecFunc = func(id string, cmd []string) (int, []byte) {
				mu.Lock()
				defer mu.Unlock()
				execs[id]++
				return 0, nil
			}

			s1 := noNetSpec("svc", 1, "signer:1")
			s1.HealthCheck = c.check
			h.apply(1, s1)
			if p := h.deployResult("svc", 1); p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_SUCCEEDED {
				t.Fatalf("gen 1: %v", p)
			}
			assertNoNetwork(t, h, "seylo-svc-1")

			s2 := cloneSpec(s1, 2, func(s *agentv1.ServiceSpec) { s.Image.Reference = "signer:2" })
			h.apply(2, s2)
			if p := h.deployResult("svc", 2); p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_SUCCEEDED {
				t.Fatalf("gen 2: %v", p)
			}
			h.settle()
			if got := h.running("svc"); !slices.Equal(got, []string{"seylo-svc-2"}) {
				t.Fatalf("running = %v", got)
			}
			assertNoNetwork(t, h, "seylo-svc-2")
			if c.check.GetCommand() != nil {
				c2, _ := h.eng.Get("seylo-svc-2")
				mu.Lock()
				n := execs[c2.ID]
				mu.Unlock()
				if n == 0 {
					t.Fatal("the command check never ran in the new container")
				}
			}
			if st := h.state.get("svc"); st.GetPhase() != agentv1.ServicePhase_SERVICE_PHASE_RUNNING || st.GetGeneration() != 2 {
				t.Fatalf("status = %v", st)
			}
			if calls := spy.list(); len(calls) != 0 {
				t.Fatalf("network calls = %v", calls)
			}
			if slices.Contains(h.eng.Networks(), docker.ProjectNetwork("p1")) {
				t.Fatalf("a project network was made for a service without a network: %v", h.eng.Networks())
			}
			if ups := h.router.get("svc"); len(ups) != 0 {
				t.Fatalf("upstreams = %v", ups)
			}
			if _, err := h.rt.Resolve(context.Background(), "svc", 80); !errors.Is(err, ErrNotRunning) {
				t.Fatalf("Resolve = %v, want ErrNotRunning", err)
			}
		})
	}
}

// The health gate works without an address: a command check that fails
// in the new container fails the deploy, and the old one keeps running.
func TestNoNetworkFailingCommandKeepsTheOldGeneration(t *testing.T) {
	h, _ := newNoNetHarness(t)
	s1 := noNetSpec("svc", 1, "signer:1")
	s1.HealthCheck = commandProbe("test", "-f", "/tmp/ready")
	h.eng.ExecFunc = func(id string, cmd []string) (int, []byte) {
		if c, ok := h.eng.Get(id); ok && c.Spec.Image == "signer:2" {
			return 1, []byte("not ready")
		}
		return 0, nil
	}
	h.apply(1, s1)
	h.deployResult("svc", 1)
	h.apply(2, cloneSpec(s1, 2, func(s *agentv1.ServiceSpec) {
		s.Image.Reference = "signer:2"
		s.Deploy.HealthTimeout = durationpb.New(200 * time.Millisecond)
	}))
	p := h.deployResult("svc", 2)
	if p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_FAILED || !strings.Contains(p.GetMessage(), "command check exited 1") {
		t.Fatalf("gen 2: %v", p)
	}
	h.settle()
	if got := h.running("svc"); !slices.Equal(got, []string{"seylo-svc-1"}) {
		t.Fatalf("running = %v", got)
	}
}

// Moving a service without a network to another project is an ordinary
// rollout: new containers labelled with the new project, never a
// re-attach. A routed service moved in the same go re-attaches (the
// proxy joins its project network too), so the test sees both paths run
// while the worker's containers are never named in a network call.
func TestNoNetworkMoveProjectRollsOutAndNeverAttaches(t *testing.T) {
	h, spy := newNoNetHarness(t)
	const proxyName = "seylo-traefik"
	h.stop()
	h.routerAs = proxyRouter{fakeRouter: h.router, name: proxyName}
	h.start()
	h.eng.AddContainer(docker.ContainerSpec{Name: proxyName, Image: "traefik:v3"}, true)

	web := appSpec("web", 1, "web:1")
	// The fake's addresses answer no TCP: the real prober checks it by exec.
	web.HealthCheck = commandProbe("true")
	worker := noNetSpec("svc", 1, "signer:1")
	h.apply(1, web)
	h.apply(2, worker)
	h.deployResult("web", 1)
	h.deployResult("svc", 1)
	before, _ := h.eng.Get("seylo-svc-1")
	if got := networksOf(h, proxyName); !slices.Contains(got, docker.ProjectNetwork("p1")) {
		t.Fatalf("the proxy did not join the routed service's network: %v (calls %v)", got, spy.list())
	}

	h.apply(3, cloneSpec(web, 2, func(s *agentv1.ServiceSpec) { s.ProjectId = "p2" }))
	h.apply(4, cloneSpec(worker, 2, func(s *agentv1.ServiceSpec) { s.ProjectId = "p2" }))
	if p := h.deployResult("web", 2); p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_SUCCEEDED {
		t.Fatalf("web move: %v", p)
	}
	if p := h.deployResult("svc", 2); p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_SUCCEEDED {
		t.Fatalf("worker move: %v", p)
	}
	h.settle()

	// Control: the routed service moved without a restart, on p2 now.
	if got := networksOf(h, "seylo-web-1"); !slices.Equal(got, []string{docker.ProjectNetwork("p2")}) {
		t.Fatalf("web networks = %v", got)
	}
	if !slices.ContainsFunc(spy.list(), func(c netCall) bool { return c.op == "connect" && c.network == docker.ProjectNetwork("p2") }) {
		t.Fatalf("no re-attach happened: %v", spy.list())
	}
	// The worker rolled: a new container on network none for p2.
	if _, ok := h.eng.Get(before.ID); ok {
		t.Fatal("the old worker container is still there")
	}
	if got := h.running("svc"); !slices.Equal(got, []string{"seylo-svc-2"}) {
		t.Fatalf("running = %v", got)
	}
	assertNoNetwork(t, h, "seylo-svc-2")
	if l := labelsOf(h, "seylo-svc-2"); l[docker.LabelProject] != "p2" {
		t.Fatalf("labels = %v", l)
	}
	if calls := spy.touching(h, "svc"); len(calls) != 0 {
		t.Fatalf("network calls naming the worker = %v", calls)
	}
	// Containers of the worker that are gone by now were never named
	// either (spy.touching only knows the live ones).
	for _, c := range spy.list() {
		if c.container == before.ID || c.container == before.Spec.Name {
			t.Fatalf("network call naming the old worker container: %v", c)
		}
	}
	if rec, err := loadRecord(h.layout, "svc"); err != nil || len(rec.Reattached) != 0 {
		t.Fatalf("record = %+v, %v", rec, err)
	}
}

// A container that carries the spec hash of a service without a network
// but was made on a network (an agent that kept the field as an unknown
// one hashes it the same) never serves that spec: a deploy replaces it
// with one on network none, instead of adopting it.
func TestNoNetworkNeverAdoptsANetworkedContainer(t *testing.T) {
	h, _ := newNoNetHarness(t)
	spec := noNetSpec("svc", 2, "signer:1")
	if err := h.eng.EnsureNetwork(context.Background(), docker.ProjectNetwork("p1"), nil); err != nil {
		t.Fatal(err)
	}
	old := h.eng.AddContainer(docker.ContainerSpec{
		Name: "seylo-svc-1", Image: "signer:1", Network: docker.ProjectNetwork("p1"), Aliases: []string{"signer"},
		Labels: docker.InstanceLabels{ServiceID: "svc", ProjectID: "p1", Kind: "app", Generation: 1, SpecHash: SpecHash(spec)}.Map(),
	}, true)
	h.apply(1, spec)
	if p := h.deployResult("svc", 2); p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_SUCCEEDED {
		t.Fatalf("deploy: %v", p)
	}
	h.settle()
	if _, ok := h.eng.Get(old); ok {
		t.Fatal("the container on the project network was adopted")
	}
	assertNoNetwork(t, h, "seylo-svc-2")
}

// validateSpec refuses everything a service without a network could
// never use, and an unknown network mode.
func TestValidateSpecWithoutANetwork(t *testing.T) {
	ok := []struct {
		name string
		edit func(*agentv1.ServiceSpec)
	}{
		{"plain worker", nil},
		{"command probe", func(s *agentv1.ServiceSpec) { s.HealthCheck = commandProbe("true") }},
		{"image probe", func(s *agentv1.ServiceSpec) {
			s.HealthCheck = &agentv1.HealthCheck{Probe: &agentv1.HealthCheck_Image{Image: &agentv1.ImageProbe{}}}
		}},
		{"check timings only", func(s *agentv1.ServiceSpec) {
			s.HealthCheck = &agentv1.HealthCheck{Interval: durationpb.New(time.Second)}
		}},
		{"cron jobs and replicas", func(s *agentv1.ServiceSpec) {
			s.CronJobs = []*agentv1.CronJob{{Id: "j", Schedule: "@daily", Command: []string{"x"}}}
			s.Replicas = 3
		}},
		{"compose member", func(s *agentv1.ServiceSpec) {
			s.Kind = agentv1.ServiceKind_SERVICE_KIND_COMPOSE_MEMBER
			s.KindSpec = &agentv1.ServiceSpec_ComposeMember{ComposeMember: &agentv1.ComposeMemberSpec{}}
		}},
		{"cron service", func(s *agentv1.ServiceSpec) {
			s.Kind = agentv1.ServiceKind_SERVICE_KIND_CRON
			s.KindSpec = &agentv1.ServiceSpec_Cron{Cron: &agentv1.CronSpec{Schedule: "@hourly"}}
		}},
		{"a disabled tunnel", func(s *agentv1.ServiceSpec) {
			s.DevAccess = &agentv1.DevAccess{CloudflareTunnel: &agentv1.CloudflareTunnel{}}
		}},
	}
	for _, c := range ok {
		s := cloneSpec(noNetSpec("svc", 1, "signer:1"), 1, c.edit)
		if err := validateSpec(s); err != nil {
			t.Errorf("%s: %v", c.name, err)
		}
	}
	bad := []struct {
		name string
		edit func(*agentv1.ServiceSpec)
		want string
	}{
		{"ports", func(s *agentv1.ServiceSpec) {
			s.Ports = []*agentv1.PortSpec{{ContainerPort: 80, Protocol: agentv1.PortProtocol_PORT_PROTOCOL_TCP}}
		}, "has no ports"},
		{"routes", func(s *agentv1.ServiceSpec) {
			s.Routing = &agentv1.Routing{Routes: []*agentv1.Route{{Id: "r", Hosts: []string{"a.example.com"}}}}
		}, "has no domains"},
		{"aliases", func(s *agentv1.ServiceSpec) { s.NetworkAliases = []string{"sign"} }, "no network aliases"},
		{"timed expose", func(s *agentv1.ServiceSpec) {
			s.DevAccess = &agentv1.DevAccess{TimedExposes: []*agentv1.TimedExpose{{Id: "e", ContainerPort: 80, AllowedSourceCidrs: []string{"192.0.2.1/32"}}}}
		}, "IP:port"},
		{"tunnel", func(s *agentv1.ServiceSpec) {
			s.DevAccess = &agentv1.DevAccess{CloudflareTunnel: &agentv1.CloudflareTunnel{Enabled: true, TargetPort: 80}}
		}, "Cloudflare tunnel"},
		{"tcp check", func(s *agentv1.ServiceSpec) {
			s.HealthCheck = &agentv1.HealthCheck{Probe: &agentv1.HealthCheck_Tcp{Tcp: &agentv1.TcpProbe{Port: 80}}}
		}, "TCP or HTTP health check"},
		{"http check", func(s *agentv1.ServiceSpec) {
			s.HealthCheck = &agentv1.HealthCheck{Probe: &agentv1.HealthCheck_Http{Http: &agentv1.HttpProbe{Port: 80}}}
		}, "TCP or HTTP health check"},
		{"database", func(s *agentv1.ServiceSpec) {
			s.Kind = agentv1.ServiceKind_SERVICE_KIND_DATABASE
			s.KindSpec = &agentv1.ServiceSpec_Database{Database: &agentv1.DatabaseSpec{}}
		}, "database cannot run without a network"},
		{"box", func(s *agentv1.ServiceSpec) {
			s.Kind = agentv1.ServiceKind_SERVICE_KIND_BOX
			s.KindSpec = &agentv1.ServiceSpec_Box{Box: &agentv1.BoxSpec{}}
		}, "Box cannot run without a network"},
		{"panel", func(s *agentv1.ServiceSpec) {
			s.Id, s.ProjectId, s.Protected = docker.PanelServiceID, docker.PanelProjectID, true
		}, "panel's own services"},
		{"unknown mode", func(s *agentv1.ServiceSpec) { s.Container.Network = agentv1.NetworkMode(7) }, "unknown network mode 7"},
	}
	for _, c := range bad {
		s := cloneSpec(noNetSpec("svc", 1, "signer:1"), 1, c.edit)
		err := validateSpec(s)
		if !errors.Is(err, ErrInvalidSpec) || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v, want ErrInvalidSpec with %q", c.name, err, c.want)
		}
	}
	// The same fields on a service with a network stay fine.
	with := appSpec("svc", 1, "app:1")
	with.NetworkAliases = []string{"api"}
	with.HealthCheck = &agentv1.HealthCheck{Probe: &agentv1.HealthCheck_Tcp{Tcp: &agentv1.TcpProbe{Port: 80}}}
	if err := validateSpec(with); err != nil {
		t.Fatalf("project network: %v", err)
	}
}

// A refused spec never reaches the node: the service keeps running its
// last valid spec, on its network, and the refusal names the reason.
func TestRefusedNoNetworkSpecKeepsTheLastValidOne(t *testing.T) {
	h := newHarness(t)
	s1 := appSpec("svc", 1, "app:v1")
	if _, _, err := h.rt.Sync(context.Background(), &agentv1.DesiredState{Revision: 1, Services: []*agentv1.ServiceSpec{s1}}); err != nil {
		t.Fatal(err)
	}
	h.settle()
	h.deployResult("svc", 1)
	// NONE with the service's port and domain still on it.
	bad := cloneSpec(s1, 2, func(s *agentv1.ServiceSpec) {
		s.Container = &agentv1.ContainerConfig{Network: agentv1.NetworkMode_NETWORK_MODE_NONE}
	})
	_, refused, err := h.rt.Sync(context.Background(), &agentv1.DesiredState{Revision: 2, Services: []*agentv1.ServiceSpec{bad}})
	if err != nil {
		t.Fatal(err)
	}
	h.settle()
	if len(refused) != 1 || !strings.Contains(refused[0].GetMessage(), "a service without a network has no ports") {
		t.Fatalf("refused = %v", refused)
	}
	if got := h.running("svc"); !slices.Equal(got, []string{"seylo-svc-1"}) {
		t.Fatalf("running = %v", got)
	}
	if c, _ := h.eng.Get("seylo-svc-1"); c.Spec.Network != docker.ProjectNetwork("p1") {
		t.Fatalf("network = %q", c.Spec.Network)
	}
}

// containerSpec for a service without a network: network none and no
// names; with one, its project network and its names, as before.
func TestContainerSpecNetwork(t *testing.T) {
	none := containerSpec(noNetSpec("svc", 1, "signer:1"), "signer:1", 1, 0, "h", nil, nil)
	if none.Network != docker.NoNetwork || none.Aliases != nil || none.Publish != nil {
		t.Fatalf("none: network %q aliases %v publish %v", none.Network, none.Aliases, none.Publish)
	}
	if none.Hostname != "signer" {
		t.Fatalf("hostname = %q", none.Hostname)
	}
	app := appSpec("svc", 1, "app:1")
	app.NetworkAliases = []string{"api"}
	with := containerSpec(app, "app:1", 1, 0, "h", nil, nil)
	if with.Network != docker.ProjectNetwork("p1") || !slices.Equal(with.Aliases, []string{"web", "api"}) {
		t.Fatalf("project network: network %q aliases %v", with.Network, with.Aliases)
	}
}

// specWithInit0229 is an app spec as a 0.2.29 panel sends it: init mode,
// a volume of another service, an alias and the image's health check.
func specWithInit0229() *agentv1.ServiceSpec {
	return &agentv1.ServiceSpec{
		Id: "svc00000000000002", ProjectId: "prj00000000000001", Name: "signer",
		Kind: agentv1.ServiceKind_SERVICE_KIND_APP, Generation: 12,
		Image: &agentv1.ImageRef{Reference: "ghcr.io/acme/signer:3", Digest: "sha256:5f1d0e8c2a7b4e6f9a3c1d2e4b6a8c0e2f4a6b8c0d2e4f6a8b0c2d4e6f8a0b2c"},
		Container: &agentv1.ContainerConfig{
			Command: []string{"./sign-worker"}, StopSignal: "SIGTERM", StopGracePeriod: durationpb.New(10 * time.Second),
			Init: agentv1.InitMode_INIT_MODE_AUTO,
		},
		Env:            []*agentv1.EnvVar{{Name: "QUEUE", Value: "/jobs"}, {Name: "KEY_PASS", Value: "s3cret", Secret: true}},
		Volumes:        []*agentv1.VolumeMount{{Name: "jobs", ContainerPath: "/jobs", OwnerServiceId: "svc00000000000001"}},
		Ports:          []*agentv1.PortSpec{{ContainerPort: 8080, Protocol: agentv1.PortProtocol_PORT_PROTOCOL_TCP}},
		NetworkAliases: []string{"signer-internal"},
		HealthCheck:    &agentv1.HealthCheck{Probe: &agentv1.HealthCheck_Image{Image: &agentv1.ImageProbe{}}},
	}
}

// A spec without a network mode hashes exactly as under 0.2.29 (the value
// below came from the tree before the field) and as an explicit
// UNSPECIFIED, so the containers it runs are adopted as they are after an
// agent update and nothing restarts. NONE is part of the hash: it applies
// with new containers.
func TestNetworkModeSpecHash(t *testing.T) {
	const golden0229 = "cf429c6254717b04"
	if got := SpecHash(specWithInit0229()); got != golden0229 {
		t.Fatalf("SpecHash = %s, want the 0.2.29 value %s", got, golden0229)
	}
	// The 0.2.13 spec keeps its value too (no init, no network).
	if got := SpecHash(appSpec0213()); got != "3b1bd366f2c9c927" {
		t.Fatalf("0.2.13 SpecHash = %s", got)
	}
	explicit := specWithInit0229()
	explicit.Container.Network = agentv1.NetworkMode_NETWORK_MODE_UNSPECIFIED
	if got := SpecHash(explicit); got != golden0229 {
		t.Fatalf("explicit UNSPECIFIED = %s, want %s", got, golden0229)
	}
	none := specWithInit0229()
	none.Container.Network = agentv1.NetworkMode_NETWORK_MODE_NONE
	if SpecHash(none) == golden0229 {
		t.Fatal("NONE did not change the hash")
	}
	// An agent that kept NONE as an unknown field hashes it the same (so
	// TestNoNetworkNeverAdoptsANetworkedContainer matters).
	older := specWithInit0229()
	older.Container.ProtoReflect().SetUnknown(protowire.AppendVarint(protowire.AppendTag(nil, 8, protowire.VarintType), uint64(agentv1.NetworkMode_NETWORK_MODE_NONE)))
	if SpecHash(older) != SpecHash(none) {
		t.Fatalf("unknown field %s, known %s", SpecHash(older), SpecHash(none))
	}
}
