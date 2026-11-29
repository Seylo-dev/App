package proxy

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/docker"
)

func TestCheckRouteHostCatchAll(t *testing.T) {
	if err := checkRouteHost(CatchAllHost); err != nil {
		t.Fatalf("* refused: %v", err)
	}
	for _, h := range []string{"**", "*x", "x*", "* ", " *", "*.", ".*", "*.*"} {
		if err := checkRouteHost(h); !errors.Is(err, ErrInvalidRoute) {
			t.Errorf("%q accepted", h)
		}
	}
	// Only route hosts take it.
	if checkHost(CatchAllHost) == nil {
		t.Error("checkHost accepts *")
	}
}

func TestCatchAllRule(t *testing.T) {
	text, err := rule(route("c", "*"))
	if err != nil || text != "HostRegexp(`^.+$`)" {
		t.Fatalf("rule %q %v", text, err)
	}
	withPath, err := rule(&agentv1.Route{Id: "c", Hosts: []string{"*"}, PathPrefix: "/api"})
	if err != nil || withPath != "HostRegexp(`^.+$`) && PathPrefix(`/api`)" {
		t.Fatalf("with path %q %v", withPath, err)
	}
	for _, hosts := range [][]string{{"*", "shop.example.com"}, {"shop.example.com", "*"}, {"*", "*.example.com"}, {"*", "*"}} {
		if _, err := rule(route("mix", hosts...)); !errors.Is(err, ErrInvalidRoute) {
			t.Errorf("%v: %v", hosts, err)
		}
	}
}

// The bands on one node: every exact Host rule above every wildcard, every
// wildcard above every catch-all, every catch-all above the Wings fork's
// catch-all (1), with the shortest names and the longest paths.
func TestCatchAllPriorityBand(t *testing.T) {
	paths := []string{"", "/", "/a", "/api", "/api/v2", "/" + strings.Repeat("x", 400)}
	top := 0
	for _, path := range paths {
		p := catchAllPriority(path)
		if p < 2 || p > catchAllBandTop {
			t.Errorf("%q: priority %d outside [2, %d]", path, p, catchAllBandTop)
		}
		top = max(top, p)
	}
	for _, base := range []string{"a.b", "x.co", "starsell.net", strings.Repeat("a", 60) + ".example.co.il"} {
		shortestExact := len(fmt.Sprintf("Host(`a.%s`)", base))
		for _, path := range paths {
			if w := wildcardPriority(base, path); w <= top || w >= shortestExact {
				t.Errorf("wildcard %s %q: %d not in (%d, %d)", base, path, w, top, shortestExact)
			}
		}
	}
	// The shortest exact rule the panel can produce outranks the whole catch-all band.
	if len("Host(`a.b`)") <= top {
		t.Errorf("Host(`a.b`) does not outrank the catch-all band (%d)", top)
	}
	if catchAllPriority("") != 2 || catchAllPriority("/") != 2 || catchAllPriority("/api") != 5 ||
		!(catchAllPriority("/api/v2") > catchAllPriority("/api")) {
		t.Errorf("path order: %d %d %d %d", catchAllPriority(""), catchAllPriority("/"), catchAllPriority("/api"), catchAllPriority("/api/v2"))
	}
}

func TestBuildCatchAllRoute(t *testing.T) {
	all := onHTTPS(route("c", "*"))
	all.AcmeHold = true
	api := &agentv1.Route{Id: "api", Hosts: []string{"*"}, PathPrefix: "/api", TargetPort: 3700, Https: agentv1.HttpsMode_HTTPS_MODE_ACME, RedirectToHttps: true}
	exact := route("e", "starsell.app")
	wild := route("w", "*.starsell.net")
	cfg := decodeBuild(t, BuildInput{
		Service:      app("svc1", all, api, exact, wild),
		Upstreams:    ups("http://seylo-svc1-7:3700", "http://seylo-svc1-7-1:3700"),
		Edge:         testEdge,
		ProbeSecret:  "s",
		LBEntryPoint: true,
		Settings:     &agentv1.NodeSettings{LbTls: fakeLBTLS},
	})
	band, apiBand := catchAllPriority(""), catchAllPriority("/api")
	want := map[string]int{
		"seylo-svc1-r-c":         band,
		"seylo-svc1-r-c-retry":   band,
		"seylo-svc1-r-c-http":    band,
		"seylo-svc1-r-c-lb":      band,
		"seylo-svc1-r-api":       apiBand,
		"seylo-svc1-r-api-retry": apiBand,
		"seylo-svc1-r-api-http":  apiBand,
		"seylo-svc1-r-api-lb":    apiBand,
	}
	for name, p := range want {
		r := cfg.HTTP.Routers[name]
		if r == nil {
			t.Fatalf("no %s in %v", name, slices.Sorted(maps.Keys(cfg.HTTP.Routers)))
		}
		if r.Priority != p || !strings.HasPrefix(strings.TrimPrefix(r.Rule, "("), "HostRegexp(`^.+$`)") {
			t.Errorf("%s: priority %d (want %d), rule %s", name, r.Priority, p, r.Rule)
		}
	}
	// No origin or challenge router of every host; the exact and wildcard routes keep their origin routers.
	for name, r := range cfg.HTTP.Routers {
		if strings.Contains(r.Rule, "^.+$") && (strings.Contains(r.Rule, OriginPath) || strings.Contains(r.Rule, AcmeChallengePath)) {
			t.Errorf("%s: %s", name, r.Rule)
		}
	}
	for _, name := range []string{"seylo-svc1-r-e-origin", "seylo-svc1-r-w-origin"} {
		if cfg.HTTP.Routers[name] == nil {
			t.Errorf("no %s", name)
		}
	}
	// ACME: Traefik's default certificate, no resolver, the redirect to HTTPS (acme_hold changes nothing).
	main := cfg.HTTP.Routers["seylo-svc1-r-c"]
	if main.TLS == nil || *main.TLS != (routerTLS{}) || !slices.Equal(main.EntryPoints, []string{EntryPointSecure}) {
		t.Errorf("websecure router: %+v tls %+v", main, main.TLS)
	}
	plain := cfg.HTTP.Routers["seylo-svc1-r-c-http"]
	if len(plain.Middlewares) == 0 || cfg.HTTP.Middlewares[plain.Middlewares[len(plain.Middlewares)-1]].RedirectScheme == nil {
		t.Errorf("plain HTTP does not redirect: %+v", plain)
	}
	// The order in the file: exact > wildcard > catch-all.
	exactP := len(cfg.HTTP.Routers["seylo-svc1-r-e"].Rule)
	if cfg.HTTP.Routers["seylo-svc1-r-e"].Priority != 0 {
		exactP = cfg.HTTP.Routers["seylo-svc1-r-e"].Priority
	}
	wildP := cfg.HTTP.Routers["seylo-svc1-r-w"].Priority
	if !(exactP > wildP && wildP > apiBand && apiBand > band && band > 1) {
		t.Errorf("order exact %d > wildcard %d > catch-all %d/%d > 1", exactP, wildP, apiBand, band)
	}
}

func TestBuildCatchAllHTTPSModesAndPanel(t *testing.T) {
	off := &agentv1.Route{Id: "off", Hosts: []string{"*"}, TargetPort: 80, Https: agentv1.HttpsMode_HTTPS_MODE_OFF}
	cfg := decodeBuild(t, BuildInput{Service: app("svc1", off), Upstreams: ups("http://x:80"), Edge: testEdge})
	if r := cfg.HTTP.Routers["seylo-svc1-r-off"]; r == nil || r.TLS != nil || !slices.Equal(r.EntryPoints, []string{EntryPointWeb}) || r.Priority != 2 {
		t.Fatalf("HTTPS off: %+v", r)
	}
	pem := "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n"
	custom := &agentv1.Route{Id: "c", Hosts: []string{"*"}, Https: agentv1.HttpsMode_HTTPS_MODE_CUSTOM_CERTIFICATE,
		Certificate: &agentv1.Certificate{CertPem: pem, KeyPem: "-----BEGIN PRIVATE KEY-----\nBBB\n-----END PRIVATE KEY-----\n"}}
	cfg = decodeBuild(t, BuildInput{Service: app("svc1", custom), Upstreams: ups("http://x:80")})
	if r := cfg.HTTP.Routers["seylo-svc1-r-c"]; r == nil || r.TLS == nil || *r.TLS != (routerTLS{}) || r.Priority != 2 || cfg.TLS == nil {
		t.Fatalf("custom: %+v", r)
	}
	// Never raised, also on the panel's own service.
	spec := app(docker.PanelServiceID, route("p", "panel.example.com"), route("c", "*"))
	spec.Protected = true
	cfg = decodeBuild(t, BuildInput{Service: spec, Upstreams: ups("http://x:3000"), Edge: testEdge})
	for _, suffix := range []string{"", "http"} {
		if r := cfg.HTTP.Routers[newNamer(docker.PanelServiceID).route("c", suffix)]; r == nil || r.Priority != 2 {
			t.Fatalf("catch-all %q on the panel service: %+v", suffix, r)
		}
	}
}

// One service per node has the catch-all; it may have several paths.
func TestFileRouterCatchAllIsExclusive(t *testing.T) {
	dir := t.TempDir()
	var mu sync.Mutex
	var looked []string
	r := NewFileRouter(FileConfig{
		Dir:           filepath.Join(dir, "dynamic"),
		AcmeFile:      filepath.Join(dir, "acme.json"),
		NodeAddresses: func() []string { return []string{"203.0.113.10"} },
		LookupHost: func(_ context.Context, host string) ([]string, error) {
			mu.Lock()
			looked = append(looked, host)
			mu.Unlock()
			return []string{"198.51.100.1"}, nil
		},
	})
	ctx := context.Background()
	two := app("web", route("c", "*"), &agentv1.Route{Id: "api", Hosts: []string{"*"}, PathPrefix: "/api", TargetPort: 3700, Https: agentv1.HttpsMode_HTTPS_MODE_ACME})
	if err := r.Apply(ctx, two, ups("http://x:1")); err != nil {
		t.Fatalf("one service, two catch-all paths: %v", err)
	}
	if err := r.Apply(ctx, app("other", route("c2", "*")), ups("http://y:1")); !errors.Is(err, ErrHostTaken) {
		t.Fatalf("a second service's catch-all: %v", err)
	}
	other := &agentv1.Route{Id: "c2", Hosts: []string{"*"}, PathPrefix: "/x", TargetPort: 80}
	if err := r.Apply(ctx, app("other", other), ups("http://y:1")); !errors.Is(err, ErrHostTaken) {
		t.Fatalf("a second service's catch-all with a path: %v", err)
	}
	// Exact and wildcard hosts of other services are not affected.
	if err := r.Apply(ctx, app("shop", route("s", "shop.example.com"), route("w", "*.example.com")), ups("http://z:1")); err != nil {
		t.Fatal(err)
	}
	got, err := r.Status(ctx, "web")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("status %v", got)
	}
	for _, st := range got {
		if st.GetState() != agentv1.RouteState_ROUTE_STATE_ACTIVE || st.GetCertificateExpiresAt() != nil || st.GetMessage() != "" {
			t.Fatalf("status %v", st)
		}
	}
	mu.Lock()
	if slices.Contains(looked, "*") {
		t.Fatalf("looked up *: %v", looked)
	}
	mu.Unlock()
	if _, _, err := r.RetryCertificate(ctx, "web", "c"); !errors.Is(err, ErrNotACME) {
		t.Fatalf("retry: %v", err)
	}
	// Once the catch-all's service is gone, another may have it.
	if err := r.Remove(ctx, "web"); err != nil {
		t.Fatal(err)
	}
	if err := r.Apply(ctx, app("other", route("c2", "*")), ups("http://y:1")); err != nil {
		t.Fatalf("after the owner left: %v", err)
	}
	all, exclusive := Hosts(app("other", route("c2", "*")), nil)
	if !slices.Equal(all, []string{"*"}) || !slices.Equal(exclusive, []string{"*"}) {
		t.Fatalf("hosts %v exclusive %v", all, exclusive)
	}
}
