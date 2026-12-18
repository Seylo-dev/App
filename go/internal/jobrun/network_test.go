package jobrun

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"

	"github.com/moby/moby/client"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/docker"
)

// The job containers of a service without a network (cron runs, and any
// helper made from its spec) get none either; every other service's go
// on its project network.
func TestServiceNetwork(t *testing.T) {
	for _, c := range []struct {
		name string
		mode agentv1.NetworkMode
		want string
	}{
		{"project network", agentv1.NetworkMode_NETWORK_MODE_UNSPECIFIED, docker.ProjectNetwork("p1")},
		{"no network", agentv1.NetworkMode_NETWORK_MODE_NONE, docker.NoNetwork},
	} {
		spec := &agentv1.ServiceSpec{Id: "svc", ProjectId: "p1", Container: &agentv1.ContainerConfig{Network: c.mode}}
		if got := ServiceNetwork(spec); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
	if got := ServiceNetwork(&agentv1.ServiceSpec{ProjectId: "p1"}); got != docker.ProjectNetwork("p1") {
		t.Errorf("no container config: %q", got)
	}
}

// createDaemon answers ContainerCreate and keeps its body.
type createDaemon struct {
	mu      sync.Mutex
	created map[string]any
}

func (f *createDaemon) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/containers/create") {
		http.NotFound(w, r)
		return
	}
	body, _ := io.ReadAll(r.Body)
	var v map[string]any
	_ = json.Unmarshal(body, &v)
	f.mu.Lock()
	f.created = v
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = io.WriteString(w, `{"Id":"c1","Warnings":[]}`)
}

func newCreateDocker(t *testing.T, f *createDaemon) *Docker {
	t.Helper()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	cli, err := client.New(client.WithHost("tcp://"+strings.TrimPrefix(srv.URL, "http://")), client.WithAPIVersion("1.52"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cli.Close() })
	d := New(cli, nil)
	cache := netip.MustParseAddr("169.254.53.53")
	d.DNS = func() docker.ContainerDNS {
		return docker.ContainerDNS{Servers: []netip.Addr{cache}, Cache: cache, CacheOn: true}
	}
	return d
}

func TestCreateWithoutNetwork(t *testing.T) {
	f := &createDaemon{}
	d := newCreateDocker(t, f)
	labels := Labels(Owner{ServiceID: "svc", ProjectID: "p1", Kind: "app"}, RoleCron, nil)
	if _, err := d.create(context.Background(), Spec{Name: "seylo-svc-cron-1", Image: "app:1", Labels: labels, Network: docker.NoNetwork}, false); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	created := f.created
	f.mu.Unlock()
	host, _ := created["HostConfig"].(map[string]any)
	if host["NetworkMode"] != docker.NoNetwork {
		t.Fatalf("NetworkMode = %v", host["NetworkMode"])
	}
	if dns, ok := host["Dns"]; ok && dns != nil {
		t.Fatalf("Dns = %v: a run without a network asks no DNS server", dns)
	}
	if nc, _ := created["NetworkingConfig"].(map[string]any); nc != nil {
		if ep, _ := nc["EndpointsConfig"].(map[string]any); len(ep) > 0 {
			t.Fatalf("EndpointsConfig = %v", ep)
		}
	}
	got, _ := created["Labels"].(map[string]any)
	if _, ok := got[docker.LabelDNSCache]; ok {
		t.Fatalf("labels = %v", got)
	}

	// The same run on the project network gets the cache: the network is
	// the only difference.
	if _, err := d.create(context.Background(), Spec{Name: "seylo-svc-cron-2", Image: "app:1", Labels: labels, Network: docker.ProjectNetwork("p1")}, false); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	created = f.created
	f.mu.Unlock()
	host, _ = created["HostConfig"].(map[string]any)
	got, _ = created["Labels"].(map[string]any)
	if host["NetworkMode"] != docker.ProjectNetwork("p1") || host["Dns"] == nil || got[docker.LabelDNSCache] == nil {
		t.Fatalf("project network: host %v labels %v", host, got)
	}
}

// A run without a network that asks for a name or another network is a
// bug in the caller: refused before anything reaches Docker.
func TestCreateWithoutNetworkRefusesNamesAndNetworks(t *testing.T) {
	labels := Labels(Owner{ServiceID: "svc", ProjectID: "p1", Kind: "app"}, RoleCron, nil)
	for name, spec := range map[string]Spec{
		"aliases":        {Name: "x", Image: "app:1", Labels: labels, Network: docker.NoNetwork, Aliases: []string{"web"}},
		"extra networks": {Name: "x", Image: "app:1", Labels: labels, Network: docker.NoNetwork, ExtraNetworks: []string{docker.ProjectNetwork("p1")}},
	} {
		f := &createDaemon{}
		d := newCreateDocker(t, f)
		if _, err := d.create(context.Background(), spec, false); err == nil {
			t.Errorf("%s: accepted", name)
		}
		f.mu.Lock()
		sent := f.created != nil
		f.mu.Unlock()
		if sent {
			t.Errorf("%s: sent to Docker", name)
		}
	}
}
