package proxy

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/seylo-dev/app/go/gen/brand"
)

// Entry points of the Traefik we write for. The Wings fork's Traefik uses
// the same names for web and websecure, so one route file works in both
// modes. LBEntryPoint only exists on the agent's own Traefik.
const (
	EntryPointWeb    = "web"
	EntryPointSecure = "websecure"
	// EntryPointLB receives load-balanced traffic from other nodes and
	// only routes to this node's replicas, so two nodes never bounce a
	// request between each other.
	EntryPointLB = brand.Slug + "-lb"
	// CertResolver is the ACME resolver name, the same as the Wings fork's.
	CertResolver = "le"
)

// Paths the agent's edge listener serves. Traefik rewrites matching
// requests to them; the prefix is unlikely to clash with an app's own.
const (
	// InternalPrefix starts every agent-owned path.
	InternalPrefix = "/_" + brand.Slug
	// MaintenancePath + "/<service id>" is the maintenance page.
	MaintenancePath = InternalPrefix + "/page/maintenance"
	// StatusPath + "/<service id>" is the status (down) page.
	StatusPath = InternalPrefix + "/page/status"
	// HandoffPath takes cookies handed over from an IP:port redirect.
	HandoffPath = InternalPrefix + "/handoff"
	// TicketPath?t=<ticket>[&to=/path] exchanges a panel-signed ticket for
	// a tool cookie, then redirects (to "/" by default).
	TicketPath = InternalPrefix + "/ticket"
	// ProbePath + "/<service id>/<version>" is the rollout probe.
	ProbePath = InternalPrefix + "/probe"
	// OriginPath + "<challenge>" is the origin proof the panel fetches on a
	// service's domains (edge/origin.go). Not under InternalPrefix: it is a
	// well-known path of the domain, routed on every service host.
	OriginPath = "/.well-known/" + brand.Slug + "-origin/"
	// AcmeChallengePath + "<token>" is Let's Encrypt's HTTP-01 challenge.
	// Traefik answers it on the challenge's entry point (web) by itself;
	// route files with Route.acme_challenge_on_https send it to
	// AcmeChallengeService on websecure too, for a CA that followed a
	// redirect to https in front of the node (a Cloudflare Redirect Rule or
	// Page Rule for every path; Cloudflare's Always Use HTTPS itself leaves
	// this path alone).
	AcmeChallengePath = "/.well-known/acme-challenge/"
)

// AcmeChallengeService is Traefik's own HTTP-01 challenge handler. It
// exists whenever a resolver has the HTTP challenge on, which the agent's
// Traefik and the Wings fork's both have (resolver CertResolver).
const AcmeChallengeService = "acme-http@internal"

// PageContentSecurityPolicy is sent with every page the edge serves on a
// service's domains (maintenance, status and its own default pages): a
// custom page is HTML anyone with the right to edit the service uploads,
// and it must not run scripts on the app's origin, frame, or be framed.
// Styles, images and fonts may come inline or over HTTPS. The panel's
// docs and the maintenance ops promise exactly this.
const PageContentSecurityPolicy = "default-src 'none'; style-src 'unsafe-inline' https:; img-src https: data:; font-src https: data:; frame-ancestors 'none'"

// Headers Traefik sets on requests it forwards to the edge, and the probe.
var (
	// HeaderTool names the tool ("box:<id>", "db-ui:<id>") a request to the
	// edge is for. Traefik overwrites any value the client sent.
	HeaderTool = "X-" + brandTitle + "-Tool"
	// HeaderProbe carries the agent's probe secret.
	HeaderProbe = "X-" + brandTitle + "-Probe"
	// HeaderRoute is added to probe answers: the route file version that
	// served them.
	HeaderRoute = "X-" + brandTitle + "-Route"
)

// brandTitle is the slug with a capital first letter, for header names.
var brandTitle = strings.ToUpper(brand.Slug[:1]) + brand.Slug[1:]

var (
	idPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	// Host names: lower-case DNS labels. No wildcards, no backticks (they
	// would break out of a rule).
	hostPattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
	pathPattern = regexp.MustCompile(`^/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$`)
)

func checkID(kind, id string) error {
	if !idPattern.MatchString(id) {
		return fmt.Errorf("%w: %s id %q", ErrInvalidRoute, kind, id)
	}
	return nil
}

func checkHost(host string) error {
	if len(host) > 253 || !hostPattern.MatchString(host) {
		return fmt.Errorf("%w: host %q", ErrInvalidRoute, host)
	}
	return nil
}

// WildcardCapability is advertised by agents whose route files take a
// wildcard host ("*.example.com", Route.hosts): any one label under the
// base, below every exact host (wildcardPriority), with HTTPS mode ACME
// served on Traefik's default certificate (HTTP-01 cannot issue a wildcard
// certificate). An older agent refuses the whole route file of a service
// with such a host, so the panel sends wildcard routes only to agents that
// advertised it.
const WildcardCapability = "routing.wildcard-hosts.v1"

// CatchAllHost is the route host of a catch-all route: every host that no
// other router on the node takes (catchAllPriority), for example the
// merchants' own domains Cloudflare for SaaS sends to a fallback origin.
// It is its route's only host, and only one service on a node may have it
// (Hosts lists it as exclusive).
const CatchAllHost = "*"

// CatchAllCapability is advertised by agents whose route files take the
// catch-all host "*": every host no exact or wildcard route takes, below
// every wildcard (catchAllPriority), served with HTTPS mode ACME on
// Traefik's default certificate. An older agent refuses the whole route
// file of a service with "*", so the panel sends catch-all routes only to
// agents that advertised it.
const CatchAllCapability = "routing.catch-all.v1"

// wildcardBase returns "example.com" for the route host "*.example.com"
// and ok; ok is false for every other host.
func wildcardBase(host string) (string, bool) {
	return strings.CutPrefix(host, "*.")
}

// checkRouteHost accepts what a route's hosts may be: a host name
// (checkHost), a wildcard "*.<base>" with exactly one leading "*" label
// and a base of at least two labels that passes checkHost, or the
// catch-all "*" alone. Only route hosts take these: tool hosts, database
// certificate hosts and LB names stay plain host names.
func checkRouteHost(host string) error {
	if host == CatchAllHost {
		return nil
	}
	base, wild := wildcardBase(host)
	if !wild {
		return checkHost(host)
	}
	if len(host) > 253 || !strings.Contains(base, ".") || checkHost(base) != nil {
		return fmt.Errorf("%w: wildcard host %q", ErrInvalidRoute, host)
	}
	return nil
}

// wildcardHostRegexp is the HostRegexp pattern of "*.<base>": exactly one
// DNS label under base. Traefik lower-cases the request's host before it
// matches (requestdecorator, types.CanonicalDomain) and keeps a trailing
// dot, which Host() also accepts, so the pattern takes one too.
func wildcardHostRegexp(base string) string {
	return `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.` + regexp.QuoteMeta(base) + `\.?$`
}

// Priority bands of the routes that match more than one host. Traefik
// ranks routers by priority, by default the rule's length, so a HostRegexp
// rule could outrank an exact Host rule. On a node the order is:
//
//	exact hosts     Host(`<host>`): the rule's length, at least 11
//	                (Host(`a.b`), the shortest host the panel takes);
//	wildcards       10 .. len(base)+9 (wildcardPriority);
//	catch-all       2 .. 9 (catchAllPriority);
//	Wings fork      HostRegexp(`^.+$`) on web at priority 1, which
//	                redirects plain HTTP to HTTPS (next to Wings only).
//
// Within a band a longer path prefix comes first. Agents from 0.2.25 put
// wildcards at 2 .. len(base)+9; the catch-all band below them came with
// routing.catch-all.v1.
const (
	catchAllBandTop   = 9
	wildcardBandFloor = catchAllBandTop + 1
)

// wildcardPriority is the priority of every router of a wildcard route
// ("*.<base>" with the path prefix path). The band sits below every exact
// router that can match a name under the base (its rule is at least
// Host(`<label>.<base>`), len(base)+10 characters) and above every
// catch-all router, so a name under the base goes to the wildcard before
// the catch-all, and both before the Wings fork's catch-all (a wildcard
// with HTTPS off serves plain HTTP). Within the band a longer path prefix
// comes first; paths of len(base) characters or more tie at its top. Two
// wildcards with different bases never match the same name (one label
// only), so their bands need no order between them. A base has at least
// two labels (three characters), so the band is never empty.
func wildcardPriority(base, path string) int {
	if path == "" {
		path = "/"
	}
	return min(max(catchAllBandTop+len(path), wildcardBandFloor), len(base)+9)
}

// catchAllPriority is the priority of every router of a catch-all route
// ("*" with the path prefix path): below every wildcard and exact router,
// above the Wings fork's catch-all (priority 1), so a host nobody else
// routes reaches the service on plain HTTP too. A longer path prefix comes
// first; paths over 8 characters tie at the top of the band.
func catchAllPriority(path string) int {
	if path == "" {
		path = "/"
	}
	return min(max(1+len(path), 2), catchAllBandTop)
}

func checkPath(path string) error {
	if !pathPattern.MatchString(path) || strings.Contains(path, "//") {
		return fmt.Errorf("%w: path %q", ErrInvalidRoute, path)
	}
	return nil
}

// checkUpstream accepts http(s)://host[:port] with an optional path.
func checkUpstream(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || strings.ContainsAny(raw, "`\n") {
		return fmt.Errorf("%w: upstream %q", ErrInvalidRoute, raw)
	}
	return nil
}

// namer builds the Traefik names of one service's routers, middlewares
// and services. Every name starts with seylo-<service>, so files of two
// services never collide in Traefik's merged configuration.
type namer struct{ base string }

func newNamer(serviceID string) namer { return namer{base: brand.Slug + "-" + serviceID} }

func (n namer) svc(suffix string) string {
	if suffix == "" {
		return n.base
	}
	return n.base + "-" + suffix
}

func (n namer) route(routeID, suffix string) string {
	name := n.base + "-r-" + routeID
	if suffix != "" {
		name += "-" + suffix
	}
	return name
}
