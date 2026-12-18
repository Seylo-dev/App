// Services without a network (0.2.30): docker --network none for an app or
// cron service, or compose network_mode: none. Nothing can reach one, so
// every setting that would reach it is refused while it is on, and nodes
// whose agent cannot run a container so never get one.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  domains as domainOps,
  exposures as exposureOps,
  previews as previewOps,
  services as serviceOps,
  tunnels as tunnelOps,
} from "@seylo/ops";
import { NetworkMode } from "@seylo/proto";
import { eq } from "drizzle-orm";
import { deployments, nodes, services } from "../src/db/schema";
import { compileDesiredState } from "../src/desired";
import { fingerprint, memberSpec, planStack } from "../src/modules/compose/plan";
import { resolveBuild } from "../src/modules/deployments/source";
import { buildEnvGraph } from "../src/modules/env/graph";
import { writeServiceEnv } from "../src/modules/env/store";
import { networkNoneCapability, networkOf } from "../src/modules/services/network";
import { loadService } from "../src/modules/services/rows";
import { defaultSpec, readRunSettings, readSpec, runSettingsOf } from "../src/modules/services/spec";
import { callOp, createApiKey, createUser, type TestPanel, testPanel } from "./helpers";
import { fakeAgent, seedNode, seedProject, seedService } from "./seed-helpers";

let panel: TestPanel;
let cookie: string;
let ownerId: string;
let nodeId: string;
let projectId: string;

beforeEach(async () => {
  panel = testPanel();
  const owner = await createUser(panel, "owner");
  cookie = owner.cookie;
  ownerId = owner.user.id;
  nodeId = seedNode(panel, { name: "a" }).id;
  projectId = seedProject(panel, "studio").id;
});
afterEach(() => panel.close());

const compile = (node = nodeId) =>
  compileDesiredState(panel.deps.db, node, {
    revision: 1n,
    secrets: panel.deps.secrets,
    contributors: panel.deps.agents.desired.contributors(),
  });

/** An app without ports on the node, isolated (the agent advertises it), deployed with that setting. */
async function isolated(name = "builder") {
  const id = seedService(panel, { projectId, name, ports: [], nodeIds: [nodeId], deployed: true }).id;
  const res = await callOp(panel, serviceOps.setNetwork, { serviceId: id, network: "none" }, { cookie });
  expect(res.body.error).toBeUndefined();
  const row = panel.deps.db.select().from(services).where(eq(services.id, id)).get();
  // What a deploy snapshots: the run settings of the spec as it is now.
  panel.deps.db
    .update(deployments)
    .set({ runSettings: { ...runSettingsOf(readSpec(row?.spec)) } })
    .where(eq(deployments.serviceId, id))
    .run();
  return id;
}

describe("services.setNetwork", () => {
  test("a model turns the network off as usual, and back on only once a person approves", async () => {
    fakeAgent(panel, nodeId, {}, [], [networkNoneCapability]);
    const id = seedService(panel, { projectId, name: "builder", ports: [], nodeIds: [nodeId], deployed: true }).id;
    const mcp = createApiKey(panel, ownerId, { kind: "mcp" });
    const off = await callOp(panel, serviceOps.setNetwork, { serviceId: id, network: "none" }, { bearer: mcp });
    expect(off.status).toBe(200);
    const on = await callOp(panel, serviceOps.setNetwork, { serviceId: id, network: "project" }, { bearer: mcp });
    expect(on.status).toBe(403);
    expect(on.body.error.code).toBe("APPROVAL_REQUIRED");
    expect(networkOf(panel.deps.db.select().from(services).where(eq(services.id, id)).get() as never)).toBe("none");
    // A person does it at once.
    expect((await callOp(panel, serviceOps.setNetwork, { serviceId: id, network: "project" }, { cookie })).status).toBe(200);
  });

  test("refuses while something reaches the service, and on an agent that cannot isolate it", async () => {
    const web = seedService(panel, { projectId, name: "web", ports: [3000], nodeIds: [nodeId] }).id;
    const busy = await callOp(panel, serviceOps.setNetwork, { serviceId: web, network: "none" }, { cookie });
    expect(busy.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "inUse", blockers: "ports" } });

    const bare = seedService(panel, { projectId, name: "bare", ports: [], nodeIds: [nodeId] }).id;
    const old = await callOp(panel, serviceOps.setNetwork, { serviceId: bare, network: "none" }, { cookie });
    expect(old.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "agentTooOld" } });

    fakeAgent(panel, nodeId, {}, [], [networkNoneCapability]);
    const ok = await callOp(panel, serviceOps.setNetwork, { serviceId: bare, network: "none" }, { cookie });
    expect(ok.body).toEqual({ network: "none", liveNetwork: null });
    const detail = await callOp(panel, serviceOps.get, { serviceId: bare }, { cookie });
    expect(detail.body).toMatchObject({ network: "none", liveNetwork: null });

    const back = await callOp(panel, serviceOps.setNetwork, { serviceId: bare, network: "project" }, { cookie });
    expect(back.body).toMatchObject({ network: "project" });
  });

  test("only app and cron services, never a database or a stack member", async () => {
    fakeAgent(panel, nodeId, {}, [], [networkNoneCapability]);
    const pg = seedService(panel, { projectId, name: "pg", kind: "postgres", ports: [], nodeIds: [nodeId] }).id;
    const res = await callOp(panel, serviceOps.setNetwork, { serviceId: pg, network: "none" }, { cookie });
    expect(res.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "kind" } });

    const stack = seedService(panel, { projectId, name: "stack", kind: "compose", ports: [], nodeIds: [nodeId] }).id;
    const member = seedService(panel, { projectId, name: "stack-web", ports: [], nodeIds: [nodeId] }).id;
    panel.deps.db.update(services).set({ parentId: stack }).where(eq(services.id, member)).run();
    const m = await callOp(panel, serviceOps.setNetwork, { serviceId: member, network: "none" }, { cookie });
    expect(m.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "kind" } });
    expect(m.body.error.message).toContain("network_mode: none");
  });

  test("everything that would reach it is refused while it is on", async () => {
    fakeAgent(panel, nodeId, {}, [], [networkNoneCapability]);
    const id = await isolated();
    const noNetwork = { code: "CONFLICT", details: { reason: "noNetwork" } };

    expect((await callOp(panel, domainOps.add, { serviceId: id, host: "builder.example.com" }, { cookie })).body.error).toMatchObject(
      noNetwork,
    );
    expect((await callOp(panel, domainOps.addAuto, { serviceId: id }, { cookie })).body.error).toMatchObject(noNetwork);
    const ports = await callOp(panel, serviceOps.update, { serviceId: id, ports: [{ containerPort: 3000, protocol: "tcp" }] }, { cookie });
    expect(ports.body.error).toMatchObject(noNetwork);
    expect((await callOp(panel, serviceOps.usePort, { serviceId: id, port: 3000 }, { cookie })).body.error).toMatchObject(noNetwork);
    const check = { intervalSeconds: 10, timeoutSeconds: 5, startPeriodSeconds: 0, failureThreshold: 3 };
    const tcp = await callOp(
      panel,
      serviceOps.setHealthCheck,
      { serviceId: id, healthCheck: { probe: { type: "tcp", port: 3000 }, ...check } },
      { cookie },
    );
    expect(tcp.body.error).toMatchObject(noNetwork);
    const command = await callOp(
      panel,
      serviceOps.setHealthCheck,
      { serviceId: id, healthCheck: { probe: { type: "command", command: ["test", "-f", "/data/builds/heartbeat.json"] }, ...check } },
      { cookie },
    );
    expect(command.body.error).toBeUndefined();
    expect(
      (await callOp(panel, exposureOps.openTimed, { serviceId: id, durationMinutes: 10, allowedCidrs: ["198.51.100.1/32"] }, { cookie }))
        .body.error,
    ).toMatchObject(noNetwork);
    expect((await callOp(panel, exposureOps.setFirstRun, { serviceId: id, open: true }, { cookie })).body.error).toMatchObject(noNetwork);
    expect((await callOp(panel, tunnelOps.set, { serviceId: id, enabled: true, mode: "quick" }, { cookie })).body.error).toMatchObject(
      noNetwork,
    );
    expect(
      (await callOp(panel, previewOps.updateSettings, { serviceId: id, enabled: true, acknowledgeSharedEnv: true }, { cookie })).body.error,
    ).toMatchObject(noNetwork);
  });
});

describe("what the node gets", () => {
  test("a container without a network: no ports, aliases or routes", async () => {
    fakeAgent(panel, nodeId, {}, [], [networkNoneCapability]);
    const id = await isolated();
    const spec = compile().services.find((s) => s.id === id);
    expect(spec?.container?.network).toBe(NetworkMode.NONE);
    expect(spec?.ports).toEqual([]);
    expect(spec?.networkAliases).toEqual([]);
    expect(spec?.stopped).toBe(false);
    // It no longer has a name on the project network: the other services' builtins say so.
    const graph = buildEnvGraph(panel.deps, projectId);
    expect(graph.value("builder", "INTERNAL_HOST")).toBe("");
    expect(graph.value("builder", "INTERNAL_URL")).toBe("");
  });

  test("a node whose agent cannot isolate it keeps it stopped instead of on the project network", async () => {
    const agent = fakeAgent(panel, nodeId, {}, [], [networkNoneCapability]);
    const id = await isolated();
    agent.disconnect();
    // The stored facts of an older agent (it reconnected after a downgrade).
    panel.deps.db
      .update(nodes)
      .set({ facts: { hostname: "a", capabilities: [] } })
      .where(eq(nodes.id, nodeId))
      .run();
    const spec = compile().services.find((s) => s.id === id);
    expect(spec?.stopped).toBe(true);
  });

  test("a TCP check that got past the ops sends it stopped and without the check, which the agent takes", async () => {
    fakeAgent(panel, nodeId, {}, [], [networkNoneCapability]);
    const id = await isolated();
    const deployment = panel.deps.db.select().from(deployments).where(eq(deployments.serviceId, id)).get();
    const run = { ...(deployment?.runSettings as Record<string, unknown>) };
    run.healthCheck = {
      probe: { type: "tcp", port: 3000 },
      intervalSeconds: 5,
      timeoutSeconds: 3,
      startPeriodSeconds: 0,
      failureThreshold: 3,
    };
    panel.deps.db.update(deployments).set({ runSettings: run }).where(eq(deployments.serviceId, id)).run();
    const spec = compile().services.find((s) => s.id === id);
    expect(spec?.container?.network).toBe(NetworkMode.NONE);
    expect(spec?.stopped).toBe(true);
    // The agent refuses a TCP or HTTP probe without a network even on a stopped spec, and would keep the last.
    expect(spec?.healthCheck).toBeUndefined();
  });

  test("a deploy from before 0.2.30 reads as the project network, how it ran", () => {
    const spec = { ...defaultSpec(), network: "none" as const };
    expect(readRunSettings(null, spec).network).toBe("project");
    expect(readRunSettings({ ...runSettingsOf(spec), network: undefined }, spec).network).toBe("project");
    expect(readRunSettings(runSettingsOf(spec), spec).network).toBe("none");
  });

  test("a project service keeps its spec and its hash as before", async () => {
    const id = seedService(panel, { projectId, name: "web", ports: [3000], nodeIds: [nodeId], deployed: true }).id;
    const spec = compile().services.find((s) => s.id === id);
    expect(spec?.container?.network).toBe(NetworkMode.UNSPECIFIED);
    expect(spec?.ports.length).toBe(1);
  });
});

describe("compose network_mode: none", () => {
  const source = { type: "inline" as const, yaml: "" };

  test("is honoured, takes no ports and warns only for other modes", () => {
    const plan = planStack("ek", { services: { builder: { image: "alpine", network_mode: "none" }, admin: { image: "nginx" } } }, source);
    const builder = plan.members.find((m) => m.composeService === "builder");
    expect(builder?.network).toBe("none");
    expect(plan.members.find((m) => m.composeService === "admin")?.network).toBe("project");
    expect(plan.warnings.join("\n")).not.toContain("network_mode");
    expect(memberSpec(builder as never, source, defaultSpec()).network).toBe("none");

    const host = planStack("ek", { services: { web: { image: "nginx", network_mode: "host" } } }, source);
    expect(host.warnings.join("\n")).toContain("network_mode");

    expect(() =>
      planStack("ek", { services: { builder: { image: "alpine", network_mode: "none", ports: [{ target: 80 }] } } }, source),
    ).toThrow("network_mode: none takes no ports");
  });

  test("a member on the project network keeps its fingerprint", () => {
    const plan = planStack("ek", { services: { admin: { image: "nginx" } } }, source);
    const member = plan.members[0];
    const spec = memberSpec(member as never, source, defaultSpec());
    const isolatedSpec = { ...spec, network: "none" as const };
    expect(fingerprint(spec, "", [])).not.toBe(fingerprint(isolatedSpec, "", []));
    expect(fingerprint(spec, "", [])).not.toContain("network");
  });
});

describe("builds", () => {
  test("a service without a network gets none of its variables in its build, which has the build node's network", async () => {
    fakeAgent(panel, nodeId, {}, [], [networkNoneCapability]);
    const id = seedService(panel, { projectId, name: "builder", ports: [], nodeIds: [nodeId], deployed: true }).id;
    const seeded = loadService(panel.deps.db, id);
    const built = { ...readSpec(seeded.spec), source: { type: "upload" as const, fileName: "builder.tar.gz" } };
    panel.deps.db.update(services).set({ spec: built }).where(eq(services.id, id)).run();
    // A fake key, joined at runtime so secret scanners don't flag the fixture.
    writeServiceEnv(panel.deps.db, panel.deps.secrets, id, `SIGNING_KEY=${["-----BEGIN", "fake"].join(" ")}\nMODE=release\n`, null);
    const build = async () => {
      const service = loadService(panel.deps.db, id);
      const resolved = await resolveBuild(panel.deps, {
        service,
        spec: readSpec(service.spec),
        buildId: "b1",
        generation: 1,
        commitSha: null,
        uploadId: "u1",
      });
      return resolved.request.env.map((v) => v.name);
    };
    expect(await build()).toEqual(["SIGNING_KEY", "MODE"]);
    expect((await callOp(panel, serviceOps.setNetwork, { serviceId: id, network: "none" }, { cookie })).status).toBe(200);
    expect(await build()).toEqual([]);
  });
});
