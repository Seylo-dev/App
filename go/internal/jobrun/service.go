package jobrun

import (
	"fmt"
	"strings"

	"github.com/seylo-dev/app/go/gen/brand"
	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/datadir"
	"github.com/seylo-dev/app/go/internal/docker"
)

// Helpers that turn a ServiceSpec into the pieces of a job container: the
// same image, env, volumes and network (or none) as the service.

// ImageRef is the reference to run: pinned to the digest when the panel
// sent one (that is what makes rollbacks exact), else the reference. A tag
// stays (repo:tag@digest): Docker runs the digest and ignores the tag, and
// docker ps shows repo:tag instead of a bare image id.
func ImageRef(ref *agentv1.ImageRef) string {
	r, digest := ref.GetReference(), ref.GetDigest()
	if digest == "" || strings.Contains(r, "@") {
		return r
	}
	if r == "" {
		return digest
	}
	return r + "@" + digest
}

// KindLabel is the seylo.kind label value of a service kind: "app",
// "database", "cron", ...
func KindLabel(k agentv1.ServiceKind) string {
	return strings.ToLower(strings.TrimPrefix(k.String(), "SERVICE_KIND_"))
}

// OwnerOf is the label owner of containers made for spec.
func OwnerOf(spec *agentv1.ServiceSpec) Owner {
	return Owner{
		ServiceID:  spec.GetId(),
		ProjectID:  spec.GetProjectId(),
		Kind:       KindLabel(spec.GetKind()),
		Generation: spec.GetGeneration(),
		Protected:  spec.GetProtected(),
	}
}

// Env is the service env as KEY=value pairs.
func Env(spec *agentv1.ServiceSpec) []string {
	out := make([]string, 0, len(spec.GetEnv()))
	for _, e := range spec.GetEnv() {
		out = append(out, e.GetName()+"="+e.GetValue())
	}
	return out
}

// Secrets are the values of env vars marked secret, for redaction.
func Secrets(spec *agentv1.ServiceSpec) []string {
	var out []string
	for _, e := range spec.GetEnv() {
		if e.GetSecret() {
			out = append(out, e.GetValue())
		}
	}
	return out
}

// VolumeBinds binds the service's volumes from their folders under the
// data dir, exactly where the service sees them.
func VolumeBinds(layout datadir.Layout, spec *agentv1.ServiceSpec) ([]string, error) {
	out := make([]string, 0, len(spec.GetVolumes()))
	for _, v := range spec.GetVolumes() {
		owner := v.GetOwnerServiceId()
		if owner == "" {
			owner = spec.GetId()
		}
		host, err := layout.ServiceVolume(owner, v.GetName())
		if err != nil {
			return nil, err
		}
		b := host + ":" + v.GetContainerPath()
		if v.GetReadOnly() {
			b += ":ro"
		}
		out = append(out, b)
	}
	return out, nil
}

// ServiceNetwork is the network a service's job containers join (cron
// runs, backup helpers, web UIs, cloudflared): the service's project
// network, or docker.NoNetwork when the service runs without a network
// (ContainerConfig.network NONE). Every helper of a service picks its
// network here, so one of a service without a network can never land on
// the project network.
func ServiceNetwork(spec *agentv1.ServiceSpec) string {
	return docker.NetworkFor(spec.GetContainer().GetNetwork(), spec.GetProjectId())
}

// HelperName is the name of a helper container of a service, for example
// seylo-<svc>-db-ui.
func HelperName(serviceID, what string) string {
	return fmt.Sprintf("%s-%s-%s", brand.Slug, serviceID, what)
}

// ApplyResources copies the service's optional limits to a job spec.
func ApplyResources(s *Spec, r *agentv1.Resources) {
	s.MemoryLimit = r.GetMemoryLimitBytes()
	s.MemoryReservation = r.GetMemoryReservationBytes()
	s.CPUWeight = r.GetCpuWeight()
	s.PidsLimit = r.GetPidsLimit()
}
