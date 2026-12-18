package docker

import (
	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
)

// NoNetwork is ContainerSpec.Network for a container without any network
// (docker run --network none): it gets only a loopback interface, so it
// reaches nothing (other containers, the host, the internet) and nothing
// reaches it. CreateContainer gives it no aliases, no published ports and
// no DNS servers (not the node's DNS cache either, which would also put
// the cache's label on it and keep the cache's dummy interface up for a
// container that cannot use it). Docker refuses to connect such a
// container to any other network later, so it stays without one.
const NoNetwork = "none"

// NetworkFor is the network a service's containers start on, by its
// ContainerConfig.network: NoNetwork for NETWORK_MODE_NONE, else the
// project network (where the service's name and aliases resolve).
// reconcile refuses any other value before it gets here.
func NetworkFor(mode agentv1.NetworkMode, projectID string) string {
	if mode == agentv1.NetworkMode_NETWORK_MODE_NONE {
		return NoNetwork
	}
	return ProjectNetwork(projectID)
}

// HasNoNetwork reports whether spec's containers, and the cron runs next
// to them, run without any network (ContainerConfig.network NONE).
func HasNoNetwork(spec *agentv1.ServiceSpec) bool {
	return spec.GetContainer().GetNetwork() == agentv1.NetworkMode_NETWORK_MODE_NONE
}
