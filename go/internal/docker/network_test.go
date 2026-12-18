package docker

import (
	"context"
	"net/netip"
	"testing"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
)

func TestNetworkFor(t *testing.T) {
	for _, c := range []struct {
		mode agentv1.NetworkMode
		want string
	}{
		{agentv1.NetworkMode_NETWORK_MODE_UNSPECIFIED, ProjectNetwork("p1")},
		{agentv1.NetworkMode_NETWORK_MODE_NONE, NoNetwork},
	} {
		if got := NetworkFor(c.mode, "p1"); got != c.want {
			t.Errorf("%v: %q, want %q", c.mode, got, c.want)
		}
	}
	none := &agentv1.ServiceSpec{Container: &agentv1.ContainerConfig{Network: agentv1.NetworkMode_NETWORK_MODE_NONE}}
	if !HasNoNetwork(none) || HasNoNetwork(&agentv1.ServiceSpec{}) || HasNoNetwork(nil) {
		t.Fatal("HasNoNetwork")
	}
}

// A container without a network is created with network mode none and
// nothing else: no endpoint settings (Docker refuses aliases there), no
// DNS servers and no DNS cache label, even while the cache is on.
func TestCreateContainerWithoutNetwork(t *testing.T) {
	cache := netip.MustParseAddr("169.254.53.53")
	dns := ContainerDNS{Servers: []netip.Addr{cache, netip.MustParseAddr("192.0.2.1")}, Cache: cache, CacheOn: true}
	f := &fakeDaemon{}
	m := newFakeMoby(t, f)
	if _, err := m.CreateContainer(context.Background(), ContainerSpec{Name: "seylo-svc-1", Image: "app:1", Network: NoNetwork, Hostname: "signer", DNS: dns,
		Labels: map[string]string{LabelService: "svc"}}); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	created := f.created
	f.mu.Unlock()
	host, _ := created["HostConfig"].(map[string]any)
	if host["NetworkMode"] != "none" {
		t.Fatalf("NetworkMode = %v", host["NetworkMode"])
	}
	if d, ok := host["Dns"]; ok && d != nil {
		t.Fatalf("Dns = %v", d)
	}
	if nc, _ := created["NetworkingConfig"].(map[string]any); nc != nil {
		if ep, _ := nc["EndpointsConfig"].(map[string]any); len(ep) > 0 {
			t.Fatalf("EndpointsConfig = %v", ep)
		}
	}
	labels, _ := created["Labels"].(map[string]any)
	if _, ok := labels[LabelDNSCache]; ok || labels[LabelManaged] != "true" {
		t.Fatalf("labels = %v", labels)
	}

	// On a network the same spec gets the cache: the difference is the
	// network alone.
	if _, err := m.CreateContainer(context.Background(), ContainerSpec{Name: "seylo-svc-2", Image: "app:1", Network: ProjectNetwork("p1"), Aliases: []string{"web"}, DNS: dns}); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	created = f.created
	f.mu.Unlock()
	host, _ = created["HostConfig"].(map[string]any)
	labels, _ = created["Labels"].(map[string]any)
	if host["NetworkMode"] != ProjectNetwork("p1") || host["Dns"] == nil || labels[LabelDNSCache] != cache.String() {
		t.Fatalf("project network: host %v labels %v", host, labels)
	}
}

// Names and published ports on a container without a network are a bug
// in the caller: refused, never dropped or sent to Docker.
func TestCreateContainerWithoutNetworkRefusesNamesAndPorts(t *testing.T) {
	for name, spec := range map[string]ContainerSpec{
		"aliases": {Name: "x", Image: "app:1", Network: NoNetwork, Aliases: []string{"web"}},
		"publish": {Name: "x", Image: "app:1", Network: NoNetwork, Publish: []PortPublish{{HostPort: 3000, ContainerPort: 3000}}},
	} {
		f := &fakeDaemon{}
		m := newFakeMoby(t, f)
		if _, err := m.CreateContainer(context.Background(), spec); err == nil {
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

// ListContainers reports the network each container was created on, so
// reconcile can tell a container made without a network from one that
// only carries the same spec hash.
func TestListContainersReportsNetworkMode(t *testing.T) {
	f := &fakeDaemon{list: `[
		{"Id":"a","Names":["/seylo-svc-1"],"Labels":{"seylo.managed":"true"},"State":"running","HostConfig":{"NetworkMode":"none"}},
		{"Id":"b","Names":["/seylo-svc-2"],"Labels":{"seylo.managed":"true"},"State":"running","HostConfig":{"NetworkMode":"seylo-p-p1"}}
	]`}
	m := newFakeMoby(t, f)
	list, err := m.ListContainers(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, c := range list {
		got[c.ID] = c.NetworkMode
	}
	if got["a"] != NoNetwork || got["b"] != ProjectNetwork("p1") {
		t.Fatalf("network modes = %v", got)
	}
}
