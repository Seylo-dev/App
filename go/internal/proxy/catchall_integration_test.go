//go:build integration

package proxy

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
)

// TestIntegrationCatchAll runs a catch-all route file in real Traefik
// (TraefikImage) next to an exact host's file, a wildcard's file and the
// Wings fork's catch-all (priority 1), as on a node next to Wings that
// Cloudflare for SaaS sends merchants' domains to: the exact host wins on
// every path, one label under the wildcard's base goes to the wildcard,
// everything else (two labels under that base, an unrelated host) goes to
// the catch-all on plain HTTP and on HTTPS with Traefik's default
// certificate, never to the Wings fork's redirect; within the catch-all
// the longer path wins; a second service cannot take the catch-all.
func TestIntegrationCatchAll(t *testing.T) {
	e := newITEnv(t)
	if err := os.WriteFile(filepath.Join(e.router.Dir(), "0000-wings-base.yml"), []byte(wingsBaseRoutes), 0o644); err != nil {
		t.Fatal(err)
	}
	exact, wild := e.whoami("exact"), e.whoami("wild")
	all, all2 := e.whoami("all"), e.whoami("all2")

	e.apply(app("se", plainRoute("r1", "admin.wild.it.test")), exact)
	e.apply(app("sw", plainRoute("r1", "*.wild.it.test")), wild)
	// ACME without the redirect: HTTPS on the default certificate and the app on plain HTTP. /api strips its
	// prefix, so whoami's request line tells which router took a request. Two replicas: -retry halves too.
	e.apply(app("sc",
		&agentv1.Route{Id: "r1", Hosts: []string{"*"}, TargetPort: 80, Https: agentv1.HttpsMode_HTTPS_MODE_ACME, AcmeHold: true, AcmeChallengeOnHttps: true},
		&agentv1.Route{Id: "r2", Hosts: []string{"*"}, PathPrefix: "/api", StripPrefix: true, TargetPort: 80, Https: agentv1.HttpsMode_HTTPS_MODE_OFF},
	), all, all2)

	isAll := func(body string) bool {
		return strings.Contains(body, "Name: all\n") || strings.Contains(body, "Name: all2\n")
	}
	for _, path := range []string{"/", "/api/orders"} {
		if code, body, _ := e.get("admin.wild.it.test", path); code != 200 || !strings.Contains(body, "Name: exact") {
			t.Fatalf("exact host %s: %d %q", path, code, body)
		}
		// The wildcard's band is above every catch-all path.
		if code, body, _ := e.get("shop.wild.it.test", path); code != 200 || !strings.Contains(body, "Name: wild") || !strings.Contains(body, "GET "+path+" ") {
			t.Fatalf("wildcard %s: %d %q", path, code, body)
		}
	}
	for _, host := range []string{"store.synce.test", "STORE.Synce.Test", "a.b.wild.it.test", "wild.it.test", "x.io"} {
		code, body, h := e.get(host, "/p")
		if code != 200 || !isAll(body) || !strings.Contains(body, "GET /p ") {
			t.Fatalf("%s: %d %q (Location %q)", host, code, body, h.Get("Location"))
		}
		code, body, _ = e.get(host, "/api/orders")
		if code != 200 || !isAll(body) || !strings.Contains(body, "GET /orders ") {
			t.Fatalf("%s /api: %d %q", host, code, body)
		}
	}
	body, served := e.httpsGet("store.synce.test", "/", 15*time.Second)
	if !isAll(body) || served != "TRAEFIK DEFAULT CERT" {
		t.Fatalf("https: served %q, body %q", served, body)
	}
	st, err := e.router.Status(e.ctx, "sc")
	if err != nil || len(st) != 2 || st[0].GetState() != agentv1.RouteState_ROUTE_STATE_ACTIVE || st[1].GetState() != agentv1.RouteState_ROUTE_STATE_ACTIVE {
		t.Fatalf("status %v %v", st, err)
	}

	// A second service on the node cannot take the catch-all; the first keeps serving.
	other := e.whoami("other")
	if err := e.router.Apply(e.ctx, app("so", plainRoute("r1", "*")), []Upstream{other}); !errors.Is(err, ErrHostTaken) {
		t.Fatalf("second catch-all: %v", err)
	}
	if code, body, _ := e.get("store.synce.test", "/"); code != 200 || !isAll(body) {
		t.Fatalf("after the refused second catch-all: %d %q", code, body)
	}

	// With the redirect to HTTPS, plain HTTP redirects to the visitor's own host.
	e.apply(app("sc", &agentv1.Route{Id: "r1", Hosts: []string{"*"}, TargetPort: 80, Https: agentv1.HttpsMode_HTTPS_MODE_ACME, RedirectToHttps: true}), all)
	if code, _, h := e.get("shop.merchant.test", "/cart"); (code != 301 && code != 308) || h.Get("Location") != "https://shop.merchant.test/cart" {
		t.Fatalf("http to https: %d %q", code, h.Get("Location"))
	}
	if body, served := e.httpsGet("shop.merchant.test", "/", 15*time.Second); !strings.Contains(body, "Name: all") || served != "TRAEFIK DEFAULT CERT" {
		t.Fatalf("https after the redirect: served %q, body %q", served, body)
	}

	logs := strings.ToLower(dockerLogs(e.prefix + "-traefik"))
	if strings.Contains(logs, "unable to obtain acme certificate") || strings.Contains(logs, "error while parsing rule") ||
		strings.Contains(logs, "level=error") || strings.Contains(logs, " err ") {
		t.Fatalf("Traefik logged errors:\n%s", logs)
	}
}
