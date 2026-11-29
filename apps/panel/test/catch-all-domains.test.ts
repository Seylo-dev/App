// The catch-all domain (0.2.26, modules/domains/wildcard.ts): the host "*"
// alone takes every host that reaches the service's nodes and no exact or
// wildcard domain routes, for custom hostnames a proxy such as Cloudflare
// for SaaS sends to the node. What domains.add accepts and refuses (one
// service per node, never primary, not the panel's service, only callers
// who may edit every service on those nodes), the route the nodes get
// (only agents with routing.catch-all.v1), its DNS check and certificate
// (none to look up, the node's default), uploads, Regenerate, forwards,
// route reports and DOMAINS.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { domains as domainOps } from "@seylo/ops";
import { HttpsMode, RouteState } from "@seylo/proto";
import { eq } from "drizzle-orm";
import { domains, nodes, services } from "../src/db/schema";
import { serviceNetworking } from "../src/modules/domains/desired";
import { type DnsLookups, setDnsLookups } from "../src/modules/domains/dns";
import { applyRouteStatus } from "../src/modules/domains/tracking";
import { catchAllCapability, wildcardCapability } from "../src/modules/domains/wildcard";
import { domainHosts } from "../src/modules/env/graph";
import { callOp, createUser, grant, type TestPanel, testPanel } from "./helpers";
import { seedNode, seedProject, seedService } from "./seed-helpers";

let panel: TestPanel;
let cookie: string;
let asked: string[];
beforeEach(async () => {
  panel = testPanel();
  cookie = (await createUser(panel, "owner")).cookie;
  asked = [];
  // Every name answers the node: a catch-all must not look anything up.
  const dns: DnsLookups = {
    resolve4: async (name) => {
      asked.push(name);
      return ["88.214.55.20"];
    },
    resolve6: async () => [],
    resolveCname: async () => [],
    resolveNs: async () => [],
  };
  setDnsLookups(dns);
});
afterEach(() => {
  setDnsLookups(null);
  panel.close();
});

function capable(nodeId: string, capabilities = [wildcardCapability, catchAllCapability]) {
  panel.deps.db.update(nodes).set({ facts: { capabilities } }).where(eq(nodes.id, nodeId)).run();
}

function setup() {
  const node = seedNode(panel, { name: "il-ra", ipv4: "88.214.55.20", wildcard: "il-1.sey.lue.my" });
  capable(node.id);
  const project = seedProject(panel);
  const web = seedService(panel, { projectId: project.id, name: "web", ports: [3700], nodeIds: [node.id], deployed: true });
  return { node, project, web };
}

describe("the catch-all in domains.add", () => {
  test("* is a catch-all: not primary, DNS ok with nothing to create or look up, the node's default certificate", async () => {
    const { web } = setup();
    const added = await callOp(panel, domainOps.add, { serviceId: web.id, host: "*", targetPort: 3700 }, { cookie });
    expect(added.status).toBe(200);
    expect(added.body.domain).toMatchObject({
      host: "*",
      catchAll: true,
      primary: false,
      dnsStatus: "ok",
      targetPort: 3700,
      certificate: { status: "none", expiresAt: null, issuer: null, error: null, wildcard: "nodeDefault" },
    });
    expect(added.body.domain.wildcard).toBeUndefined();
    expect(added.body.domain.noRoute).toBeUndefined();
    expect(added.body.domain.certificate.waitingForDns).toBeUndefined();
    expect(added.body.dns).toMatchObject({ status: "ok", expected: [], found: [], zone: null });
    expect(added.body.dns.message).toContain("no DNS record of its own");
    const check = await callOp(panel, domainOps.checkDns, { serviceId: web.id, domainId: added.body.domain.id }, { cookie });
    expect(check.body).toMatchObject({ host: "*", status: "ok", expected: [] });
    expect(asked).toEqual([]);
    for (const host of ["**", "*x", "* ", "*.*"]) {
      expect([host, (await callOp(panel, domainOps.add, { serviceId: web.id, host }, { cookie })).status]).toEqual([host, 400]);
    }
  });

  test("the route: one host *, no ACME hold or challenge router, the redirect to HTTPS; agents without the capability get none", async () => {
    const { web, node } = setup();
    const exact = await callOp(panel, domainOps.add, { serviceId: web.id, host: "starsell.app" }, { cookie });
    expect(exact.body.domain.primary).toBe(true);
    await callOp(panel, domainOps.add, { serviceId: web.id, host: "*", targetPort: 3700 }, { cookie });
    const routes = serviceNetworking(panel.deps, web.id, node.id).routing.routes ?? [];
    expect(routes.map((r) => r.hosts)).toEqual([["starsell.app"], ["*"]]);
    expect(routes[1]).toMatchObject({
      hosts: ["*"],
      targetPort: 3700,
      https: HttpsMode.ACME,
      acmeHold: false,
      acmeChallengeOnHttps: false,
      redirectToHttps: true,
    });

    // A node on 0.2.25 routes wildcards but not the catch-all.
    capable(node.id, [wildcardCapability]);
    expect((serviceNetworking(panel.deps, web.id, node.id).routing.routes ?? []).map((r) => r.hosts)).toEqual([["starsell.app"]]);
    const listed = await callOp(panel, domainOps.list, { serviceId: web.id }, { cookie });
    const all = listed.body.domains.find((d: { host: string }) => d.host === "*");
    expect(all.noRoute).toEqual({ reason: "agentTooOld", nodeId: node.id, nodeName: "il-ra" });
  });

  test("one service per node: a second catch-all on a shared node, or with the same path anywhere, is refused", async () => {
    const { node, project, web } = setup();
    expect((await callOp(panel, domainOps.add, { serviceId: web.id, host: "*" }, { cookie })).status).toBe(200);
    // The same service may split it by path.
    expect((await callOp(panel, domainOps.add, { serviceId: web.id, host: "*", pathPrefix: "/api" }, { cookie })).status).toBe(200);

    const other = seedService(panel, { projectId: project.id, name: "other", ports: [80], nodeIds: [node.id], deployed: true });
    const shared = await callOp(panel, domainOps.add, { serviceId: other.id, host: "*", pathPrefix: "/other" }, { cookie });
    expect(shared.status).toBe(400);
    expect(shared.body.error.details).toEqual({ field: "host", reason: "catchAllTaken" });
    expect(shared.body.error.message).toContain("web already has the catch-all");

    const node2 = seedNode(panel, { name: "il-tlv", ipv4: "198.51.100.20", wildcard: null });
    capable(node2.id);
    const elsewhere = seedService(panel, { projectId: project.id, name: "far", ports: [80], nodeIds: [node2.id], deployed: true });
    const samePath = await callOp(panel, domainOps.add, { serviceId: elsewhere.id, host: "*" }, { cookie });
    expect(samePath.status).toBe(409);
    expect(samePath.body.error.details).toEqual({ field: "host", reason: "catchAllTaken" });
    expect((await callOp(panel, domainOps.add, { serviceId: elsewhere.id, host: "*", pathPrefix: "/far" }, { cookie })).status).toBe(200);
  });

  test("never primary, not on the panel's service, no uploaded certificate, no Regenerate", async () => {
    const { project, web } = setup();
    const primary = await callOp(panel, domainOps.add, { serviceId: web.id, host: "*", primary: true }, { cookie });
    expect(primary.status).toBe(400);
    expect(primary.body.error.details).toEqual({ field: "primary", reason: "wildcardPrimary" });
    expect(primary.body.error.message).toContain("catch-all");
    const added = await callOp(panel, domainOps.add, { serviceId: web.id, host: "*" }, { cookie });
    const ref = { serviceId: web.id, domainId: added.body.domain.id };
    expect((await callOp(panel, domainOps.setPrimary, ref, { cookie })).body.error.details.reason).toBe("wildcardPrimary");
    const upload = await callOp(
      panel,
      domainOps.setCertificate,
      { ...ref, certPem: "x".repeat(100), privateKey: "y".repeat(100) },
      { cookie },
    );
    expect(upload.status).toBe(400);
    expect(upload.body.error.details).toEqual({ field: "certPem", reason: "catchAll" });
    const retry = await callOp(panel, domainOps.retryCertificate, ref, { cookie });
    expect(retry.status).toBe(409);
    expect(retry.body.error.details.reason).toBe("wildcard");

    const panelService = seedService(panel, { projectId: project.id, name: "panel", ports: [3000] });
    panel.deps.db.update(services).set({ protected: true }).where(eq(services.id, panelService.id)).run();
    const refused = await callOp(panel, domainOps.add, { serviceId: panelService.id, host: "*" }, { cookie });
    expect(refused.body.error.details).toEqual({ field: "host", reason: "catchAllPanelService" });
  });

  test("only for callers who may edit every other service on its nodes", async () => {
    const { node, web } = setup();
    const theirs = seedService(panel, { projectId: seedProject(panel).id, name: "theirs", nodeIds: [node.id] });
    const member = await createUser(panel, "member");
    grant(panel, member.user.id, "service", web.id, ["domains.edit", "services.view"]);
    const refused = await callOp(panel, domainOps.add, { serviceId: web.id, host: "*" }, { cookie: member.cookie });
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toMatchObject({ field: "host", reason: "hostTaken" });
    grant(panel, member.user.id, "service", theirs.id, ["domains.edit"]);
    expect((await callOp(panel, domainOps.add, { serviceId: web.id, host: "*" }, { cookie: member.cookie })).status).toBe(200);
  });
});

describe("the catch-all elsewhere", () => {
  test("a redirect-only catch-all sends any host to the target; DOMAINS leaves it out; reports only set liveAt", async () => {
    const { web, node } = setup();
    await callOp(panel, domainOps.add, { serviceId: web.id, host: "starsell.app" }, { cookie });
    const fwd = await callOp(
      panel,
      domainOps.add,
      { serviceId: web.id, host: "*", forward: { url: "https://starsell.app", permanent: false, keepPath: true } },
      { cookie },
    );
    const route = (serviceNetworking(panel.deps, web.id, node.id).routing.routes ?? []).find((r) => r.hosts?.[0] === "*");
    const from = new RegExp(route?.redirects?.[0]?.from ?? "");
    expect("https://store.synce.app/p?x=1".replace(from, "https://starsell.app$1")).toBe("https://starsell.app/p?x=1");
    expect(from.test("http://anything.example:80/")).toBe(true);
    await callOp(panel, domainOps.update, { serviceId: web.id, domainId: fwd.body.domain.id, forward: null }, { cookie });

    expect(domainHosts(panel.deps.db, web.id)).toEqual(["starsell.app"]);

    const id = fwd.body.domain.id as string;
    const report = (state: RouteState) =>
      applyRouteStatus(panel.deps, { serviceId: web.id, routes: [{ routeId: id, state, message: "" }] } as never);
    expect(report(RouteState.CERTIFICATE_FAILED)).toBe(false);
    expect(report(RouteState.ACTIVE)).toBe(true);
    const row = panel.deps.db.select().from(domains).where(eq(domains.id, id)).get();
    expect([row?.certStatus, row?.liveAt instanceof Date]).toEqual(["none", true]);
  });
});
