//go:build integration

package reconcile

import (
	"context"
	"fmt"
	"net"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/cron"
	"github.com/seylo-dev/app/go/internal/docker"
	"github.com/seylo-dev/app/go/internal/jobrun"
)

// TestITNoNetwork proves the isolation of a service without a network
// (ContainerConfig.network NONE) on the VM's real Docker, with a control
// on the project network so it cannot pass by accident: in one project a
// "db" (busybox httpd), a control service and the worker without a
// network. The control reaches the db by name and by address, the node
// (the project network's gateway and the VM's own addresses, a listener
// of this test) and the internet; the worker reaches none of them, has
// only a loopback interface, and Docker reports network mode none and no
// network but "none" and refuses to connect it to the project network.
// It still trades files with the control through a shared volume, rolls
// to a new generation behind a command health check, runs cron jobs
// without a network, and its logs and stats read as usual.
func TestITNoNetwork(t *testing.T) {
	e := newIT(t)
	ctx := context.Background()

	// A listener on the node itself (every address), for "reaches the node".
	ln, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = c.Write([]byte("node-ok\n"))
			_ = c.Close()
		}
	}()
	nodePort := ln.Addr().(*net.TCPAddr).Port
	nodeAddrs := hostAddresses(t)

	dbID, ctrlID, wID := e.id("db"), e.id("control"), e.id("worker")
	project := e.prefix + "p"
	db := e.web("db", "p", "db-secret", 1)
	db.Routing = nil
	control := &agentv1.ServiceSpec{
		Id: ctrlID, ProjectId: project, Name: "control", Generation: 1,
		Kind:  agentv1.ServiceKind_SERVICE_KIND_APP,
		Image: &agentv1.ImageRef{Reference: itImage},
		Container: &agentv1.ContainerConfig{
			Command: []string{"sh", "-c", "exec sleep 3600"}, StopGracePeriod: durationpb.New(time.Second),
		},
		Volumes: []*agentv1.VolumeMount{{Name: "jobs", ContainerPath: "/jobs"}},
		Deploy:  &agentv1.DeployStrategy{HealthTimeout: durationpb.New(20 * time.Second)},
	}
	worker := &agentv1.ServiceSpec{
		Id: wID, ProjectId: project, Name: "worker", Generation: 1,
		Kind:  agentv1.ServiceKind_SERVICE_KIND_APP,
		Image: &agentv1.ImageRef{Reference: itImage},
		Container: &agentv1.ContainerConfig{
			Command:         []string{"sh", "-c", "echo worker started; sleep 1; touch /tmp/ready; exec sleep 3600"},
			StopGracePeriod: durationpb.New(time.Second),
			Network:         agentv1.NetworkMode_NETWORK_MODE_NONE,
		},
		Env:         []*agentv1.EnvVar{{Name: "ROUND", Value: "1"}},
		Volumes:     []*agentv1.VolumeMount{{Name: "jobs", ContainerPath: "/jobs", OwnerServiceId: ctrlID}},
		HealthCheck: commandProbe("test", "-f", "/tmp/ready"),
		CrashPolicy: &agentv1.CrashPolicy{Restart: true},
		Deploy:      &agentv1.DeployStrategy{HealthTimeout: durationpb.New(20 * time.Second)},
	}
	e.apply(1, db)
	e.apply(2, control)
	e.apply(3, worker)
	for _, id := range []string{dbID, ctrlID, wID} {
		if p := e.result(id, 1); p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_SUCCEEDED {
			t.Fatalf("%s: %v", id, p)
		}
	}
	e.settle()

	pnet := docker.ProjectNetwork(project)
	dbIP := e.ip(docker.ContainerName(dbID, 1, 0), "p")
	gateway := strings.TrimSpace(dockerCLI(t, "network", "inspect", "-f", "{{range .IPAM.Config}}{{.Gateway}}{{end}}", pnet))
	if dbIP == "" || gateway == "" {
		t.Fatalf("db address %q, gateway %q", dbIP, gateway)
	}
	ctrl := runningOf(t, e, ctrlID)
	wrk := runningOf(t, e, wID)
	t.Logf("project network %s: db %s, gateway %s; node addresses %v, node port %d", pnet, dbIP, gateway, nodeAddrs, nodePort)

	// Each check succeeds (exit 0) only when the target answered.
	type check struct{ name, script string }
	checks := []check{
		{"db by name", "wget -qO- -T 3 http://db:8080/ | grep -qx db-secret"},
		{"db by address", fmt.Sprintf("wget -qO- -T 3 http://%s:8080/ | grep -qx db-secret", dbIP)},
		{"node via the project gateway", fmt.Sprintf("nc -w 3 %s %d | grep -qx node-ok", gateway, nodePort)},
	}
	for _, a := range nodeAddrs {
		checks = append(checks, check{"node via " + a, fmt.Sprintf("nc -w 3 %s %d | grep -qx node-ok", a, nodePort)})
	}
	internet := []check{
		{"internet TCP 1.1.1.1:443", "nc -zw 3 1.1.1.1 443"},
		{"internet DNS lookup", "timeout 10 nslookup example.com >/dev/null 2>&1"},
	}
	for _, c := range checks {
		t.Run("control reaches "+c.name, func(t *testing.T) {
			if code, out := execIn(t, e, ctrl, c.script); code != 0 {
				t.Fatalf("exit %d: %s", code, out)
			}
		})
		t.Run("worker cannot reach "+c.name, func(t *testing.T) {
			if code, out := execIn(t, e, wrk, c.script); code == 0 {
				t.Fatalf("reached it: %s", out)
			}
		})
	}
	// Without internet in the VM the control fails these: the part is
	// skipped, loudly, never passed.
	online := true
	for _, c := range internet {
		t.Run("control reaches "+c.name, func(t *testing.T) {
			if code, out := execIn(t, e, ctrl, c.script); code != 0 {
				online = false
				t.Skipf("the VM has no internet (exit %d %s): the internet part is skipped", code, out)
			}
		})
	}
	for _, c := range internet {
		t.Run("worker cannot reach "+c.name, func(t *testing.T) {
			if !online {
				t.Skip("the VM has no internet: no control to compare with")
			}
			if code, out := execIn(t, e, wrk, c.script); code == 0 {
				t.Fatalf("reached it: %s", out)
			}
		})
	}

	t.Run("worker has only loopback", func(t *testing.T) {
		if got := interfaces(t, e, ctrl); !slices.Contains(got, "lo") || len(got) < 2 {
			t.Fatalf("control interfaces = %v (want lo and its project network's)", got)
		}
		if got := interfaces(t, e, wrk); !slices.Equal(got, []string{"lo"}) {
			t.Fatalf("worker interfaces = %v", got)
		}
		if _, out := execIn(t, e, wrk, "ip -o addr"); strings.Contains(out, "eth") || !strings.Contains(out, "127.0.0.1") {
			t.Fatalf("ip addr = %s", out)
		}
	})
	t.Run("docker inspect says none", func(t *testing.T) {
		assertNoNetworkIT(t, e, wrk)
		if mode := strings.TrimSpace(dockerCLI(t, "inspect", "-f", "{{.HostConfig.NetworkMode}}", ctrl)); mode != pnet {
			t.Fatalf("control network mode = %q", mode)
		}
	})
	t.Run("docker refuses to connect it", func(t *testing.T) {
		if err := e.eng.ConnectNetwork(ctx, pnet, wrk, nil); err == nil {
			t.Fatal("Docker connected the worker to the project network")
		} else {
			t.Logf("connect refused: %v", err)
		}
		assertNoNetworkIT(t, e, wrk)
	})
	t.Run("shared volume carries files", func(t *testing.T) {
		if code, out := execIn(t, e, wrk, "echo signed-by-worker > /jobs/signed.txt"); code != 0 {
			t.Fatalf("worker write: %d %s", code, out)
		}
		if code, out := execIn(t, e, ctrl, "cat /jobs/signed.txt"); code != 0 || out != "signed-by-worker" {
			t.Fatalf("control read: %d %q", code, out)
		}
	})
	t.Run("logs and stats", func(t *testing.T) {
		if lines := dockerTail(ctx, e.eng, wrk, 20); !slices.Contains(lines, "worker started") {
			t.Fatalf("logs = %q", lines)
		}
		var mem uint64
		var nets int
		if err := e.eng.Stats(ctx, wrk, false, func(s *docker.StatsResponse) error {
			mem, nets = s.MemoryStats.Usage, len(s.Networks)
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if mem == 0 || nets != 0 {
			t.Fatalf("stats: memory %d, networks %d", mem, nets)
		}
	})

	// A rolling redeploy behind the command check: generation 2 starts
	// next to 1, passes its check without an address, and replaces it.
	w2 := cloneOf(worker)
	w2.Generation = 2
	w2.Env = []*agentv1.EnvVar{{Name: "ROUND", Value: "2"}}
	e.apply(4, w2)
	t.Run("rolling redeploy", func(t *testing.T) {
		if p := e.result(wID, 2); p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_SUCCEEDED {
			t.Fatalf("gen 2: %v", p)
		}
		e.settle()
		list := e.containers(wID)
		if len(list) != 1 || list[0].Name != docker.ContainerName(wID, 2, 0) || list[0].State != agentv1.InstanceState_INSTANCE_STATE_RUNNING {
			t.Fatalf("containers = %+v", list)
		}
		wrk = list[0].ID
		assertNoNetworkIT(t, e, wrk)
		if got := interfaces(t, e, wrk); !slices.Equal(got, []string{"lo"}) {
			t.Fatalf("gen 2 interfaces = %v", got)
		}
		if code, out := execIn(t, e, wrk, fmt.Sprintf("wget -qO- -T 3 http://%s:8080/", dbIP)); code == 0 {
			t.Fatalf("gen 2 reached the db: %s", out)
		}
	})
	// A generation whose check never passes fails; 2 keeps running.
	w3 := cloneOf(w2)
	w3.Generation = 3
	w3.Container.Command = []string{"sh", "-c", "exec sleep 3600"}
	w3.Deploy.HealthTimeout = durationpb.New(3 * time.Second)
	e.apply(5, w3)
	t.Run("failed check keeps the old generation", func(t *testing.T) {
		if p := e.result(wID, 3); p.GetStage() != agentv1.DeployStage_DEPLOY_STAGE_FAILED {
			t.Fatalf("gen 3: %v", p)
		}
		e.settle()
		if list := e.containers(wID); len(list) != 1 || list[0].ID != wrk || list[0].State != agentv1.InstanceState_INSTANCE_STATE_RUNNING {
			t.Fatalf("containers = %+v", list)
		}
	})

	// Cron jobs next to each service: the worker's run has no network,
	// the control's (same script) reaches everything.
	t.Run("cron runs", func(t *testing.T) {
		probe := strings.Join([]string{
			`echo "IFACES $(tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' ' | sort | tr '\n' ' ')"`,
			`wget -qO- -T 3 http://db:8080/ 2>/dev/null | grep -qx db-secret && echo DB_BY_NAME=yes || echo DB_BY_NAME=no`,
			fmt.Sprintf(`nc -zw 3 %s 8080 2>/dev/null && echo DB_BY_IP=yes || echo DB_BY_IP=no`, dbIP),
			fmt.Sprintf(`nc -w 3 %s %d 2>/dev/null | grep -qx node-ok && echo NODE=yes || echo NODE=no`, gateway, nodePort),
			`nc -zw 3 1.1.1.1 443 2>/dev/null && echo INTERNET=yes || echo INTERNET=no`,
		}, "; ")
		job := []*agentv1.CronJob{{Id: "probe", Schedule: "@yearly", Command: []string{"sh", "-c", probe}}}
		cw, cc := cloneOf(w2), cloneOf(control)
		cw.CronJobs, cc.CronJobs = job, job
		d, err := jobrun.Connect(nil)
		if err != nil {
			t.Fatal(err)
		}
		s := cron.NewLocal(cron.Options{Runner: d, Layout: e.layout})
		cctx, cancel := context.WithCancel(ctx)
		defer cancel()
		reports := make(chan *agentv1.CronRun, 4)
		go func() { _ = s.Run(cctx, func(r *agentv1.CronRun) { reports <- r }) }()
		if err := s.Sync([]*agentv1.ServiceSpec{cw, cc}); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(10 * time.Second)
		for _, id := range []string{wID, ctrlID} {
			for {
				_, err := s.RunNow(cctx, &agentv1.RunCronNowRequest{ServiceId: id, CronJobId: "probe"})
				if err == nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("RunNow %s: %v", id, err)
				}
				time.Sleep(100 * time.Millisecond)
			}
		}
		got := map[string][]string{}
		for len(got) < 2 {
			select {
			case r := <-reports:
				if r.GetResult() != agentv1.CronRunResult_CRON_RUN_RESULT_SUCCEEDED {
					t.Fatalf("run of %s: %v", r.GetServiceId(), r)
				}
				got[r.GetServiceId()] = r.GetLastLines()
			case <-time.After(2 * time.Minute):
				t.Fatalf("cron reports = %v", got)
			}
		}
		t.Logf("worker run: %q", got[wID])
		t.Logf("control run: %q", got[ctrlID])
		want := map[string][]string{
			wID:    {"IFACES lo ", "DB_BY_NAME=no", "DB_BY_IP=no", "NODE=no", "INTERNET=no"},
			ctrlID: {"DB_BY_NAME=yes", "DB_BY_IP=yes", "NODE=yes"},
		}
		if online {
			want[ctrlID] = append(want[ctrlID], "INTERNET=yes")
		}
		for id, lines := range want {
			for _, l := range lines {
				if !slices.Contains(got[id], l) {
					t.Errorf("%s run lacks %q: %q", id, l, got[id])
				}
			}
		}
		if slices.Contains(got[ctrlID], "IFACES lo ") {
			t.Errorf("the control's run has only loopback: %q", got[ctrlID])
		}
	})
}

// runningOf is the id of a service's one running container.
func runningOf(t *testing.T, e *itEnv, id string) string {
	t.Helper()
	for _, c := range e.containers(id) {
		if c.State == agentv1.InstanceState_INSTANCE_STATE_RUNNING {
			return c.ID
		}
	}
	t.Fatalf("no running container of %s", id)
	return ""
}

// execIn runs a shell script in a container and returns its exit code and
// trimmed output.
func execIn(t *testing.T, e *itEnv, container, script string) (int, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	r, err := e.eng.ExecRun(ctx, container, []string{"sh", "-c", script}, 64<<10)
	if err != nil {
		t.Fatalf("exec %q: %v", script, err)
	}
	return r.ExitCode, strings.TrimSpace(string(r.Output))
}

// interfaces lists a container's network interfaces from /proc/net/dev,
// its own network namespace.
func interfaces(t *testing.T, e *itEnv, container string) []string {
	t.Helper()
	code, out := execIn(t, e, container, "cat /proc/net/dev")
	if code != 0 {
		t.Fatalf("/proc/net/dev: %d %s", code, out)
	}
	var names []string
	for _, l := range strings.Split(out, "\n") {
		name, _, ok := strings.Cut(l, ":")
		if ok && !strings.Contains(name, "|") {
			names = append(names, strings.TrimSpace(name))
		}
	}
	slices.Sort(names)
	return names
}

// assertNoNetworkIT checks Docker's own view of a container without a
// network: mode none in its host config and in the list, and no network
// but "none" (with no address).
func assertNoNetworkIT(t *testing.T, e *itEnv, container string) {
	t.Helper()
	if mode := strings.TrimSpace(dockerCLI(t, "inspect", "-f", "{{.HostConfig.NetworkMode}}", container)); mode != "none" {
		t.Fatalf("HostConfig.NetworkMode = %q", mode)
	}
	d, err := e.eng.InspectContainer(context.Background(), container)
	if err != nil {
		t.Fatal(err)
	}
	if len(d.Networks) != 1 || d.Networks[docker.NoNetwork] != "" {
		t.Fatalf("networks = %v", d.Networks)
	}
	if _, ok := d.Networks[docker.NoNetwork]; !ok {
		t.Fatalf("networks = %v", d.Networks)
	}
	list, err := e.eng.ListContainers(context.Background(), map[string]string{"seylo.it": e.prefix})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range list {
		if c.ID == container && c.NetworkMode != docker.NoNetwork {
			t.Fatalf("listed network mode = %q", c.NetworkMode)
		}
	}
	if dns := strings.TrimSpace(dockerCLI(t, "inspect", "-f", "{{json .HostConfig.Dns}}", container)); dns != "[]" && dns != "null" {
		t.Fatalf("HostConfig.Dns = %s", dns)
	}
	if docker.UsesDNSCache(d.Labels) {
		t.Fatalf("labels = %v", d.Labels)
	}
}

// hostAddresses are the VM's own IPv4 addresses outside Docker's bridges.
func hostAddresses(t *testing.T) []string {
	t.Helper()
	ifs, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, i := range ifs {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 || i.Name == "docker0" ||
			strings.HasPrefix(i.Name, "br-") || strings.HasPrefix(i.Name, "veth") || strings.HasPrefix(i.Name, "seylo") {
			continue
		}
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			if p, ok := a.(*net.IPNet); ok && p.IP.To4() != nil && !p.IP.IsLinkLocalUnicast() {
				out = append(out, p.IP.String())
			}
		}
	}
	if len(out) == 0 {
		t.Fatal("the VM has no address outside Docker")
	}
	return out
}

func dockerCLI(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %v: %v: %s", args, err, out)
	}
	return string(out)
}
