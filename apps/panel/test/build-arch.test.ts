// Builds stay on nodes of the service's CPU type (0.2.28). An image built on
// arm64 does not start on amd64 and the other way round, so with an arm64
// node that can build next to amd64 ones, pickBuildNode never sends an amd64
// service's build there (automatic picks skip it, a chosen one is refused),
// an arm64 service builds on arm64, and a service on both types is refused.
// Nodes that never reported a CPU type keep the old rule: any builder.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { builds, OpError } from "@seylo/ops";
import { pickBuildNode } from "../src/modules/deployments/source";
import { defaultSpec } from "../src/modules/services/spec";
import type { FakeAgent } from "./fake-agent";
import { callOp, createUser, type TestPanel, testPanel } from "./helpers";
import { addJoinToken, joinAgent, listen } from "./hub-helpers";
import { seedProject, seedService } from "./seed-helpers";

let panel: TestPanel;
let url: string;
const agents: FakeAgent[] = [];

beforeEach(() => {
  panel = testPanel();
  url = listen(panel);
});
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  await panel.app.stop(true);
  panel.close();
});

/** Joins a fake agent of a CPU type ("" = an agent that reports none). */
async function node(name: string, arch: string, canBuild: boolean): Promise<FakeAgent> {
  const agent = await joinAgent(panel, url, {
    token: addJoinToken(panel, undefined, { canBuild }),
    name,
    facts: { hostname: name, arch, buildx: { installed: true, version: "v0.29.1" } },
  });
  agents.push(agent);
  return agent;
}

function spec(buildNodeId: string | null = null) {
  const s = defaultSpec();
  s.build.buildNodeId = buildNodeId;
  return s;
}

function refusal(fn: () => unknown): OpError {
  try {
    fn();
  } catch (err) {
    if (err instanceof OpError) return err;
    throw err;
  }
  throw new Error("expected an OpError");
}

test("an amd64 service never builds on an arm64 node, even when that one would win the automatic pick", async () => {
  // "aarch" sorts first, so with equal free slots it would win on name alone.
  const arm = await node("aarch", "arm64", true);
  const ra = await node("il-ra", "amd64", true);
  const tlv = await node("il-tlv", "amd64", false);
  expect(pickBuildNode(panel.deps, spec(), [tlv.nodeId])).toEqual({ id: ra.nodeId, name: "il-ra" });
  // An arm64 service that can't build on its own node goes to the arm64 builder, not to il-ra.
  const armWeb = await node("arm-web", "arm64", false);
  expect(pickBuildNode(panel.deps, spec(), [armWeb.nodeId])).toEqual({ id: arm.nodeId, name: "aarch" });
  // And a service on the arm64 builder builds where it runs.
  expect(pickBuildNode(panel.deps, spec(), [arm.nodeId]).id).toBe(arm.nodeId);
});

test("a chosen build node of another CPU type stops the deploy and says why", async () => {
  const arm = await node("arm-1", "arm64", true);
  await node("il-ra", "amd64", true);
  const tlv = await node("il-tlv", "amd64", false);
  const err = refusal(() => pickBuildNode(panel.deps, spec(arm.nodeId), [tlv.nodeId]));
  expect(err.code).toBe("CONFLICT");
  expect(err.details).toMatchObject({ reason: "archMismatch" });
  expect(err.message).toBe(
    "arm-1 builds arm64 images, which do not start on this service's amd64 nodes (il-tlv). Pick an amd64 node to build on, or Automatic.",
  );
});

test("with only builders of another CPU type the refusal names them and the type it needs", async () => {
  await node("arm-1", "arm64", true);
  const tlv = await node("il-tlv", "amd64", false);
  const err = refusal(() => pickBuildNode(panel.deps, spec(), [tlv.nodeId]));
  expect(err.code).toBe("CONFLICT");
  expect(err.details).toMatchObject({ reason: "noBuilder" });
  expect(err.message).toBe(
    "No online amd64 node can build, and this service runs on amd64 nodes (il-tlv). arm-1 (arm64) builds for another CPU type, whose images would not start there. Turn on Can build for an amd64 node (Nodes) or use an image source.",
  );
});

test("a service on nodes of two CPU types cannot be built", async () => {
  await node("il-ra", "amd64", true);
  const tlv = await node("il-tlv", "amd64", false);
  const arm = await node("arm-1", "arm64", true);
  const err = refusal(() => pickBuildNode(panel.deps, spec(), [tlv.nodeId, arm.nodeId]));
  expect(err.code).toBe("CONFLICT");
  expect(err.details).toMatchObject({ reason: "mixedArch" });
  expect(err.message).toBe(
    "This service runs on amd64 nodes (il-tlv) and arm64 nodes (arm-1). An image built for one CPU type does not start on another, so one build cannot serve them all. Keep it on nodes of one type, or deploy an image made for each.",
  );
});

test("nodes that never reported a CPU type keep the old rule: any builder", async () => {
  const arm = await node("aarch", "arm64", true);
  const old = await node("old", "", false);
  expect(pickBuildNode(panel.deps, spec(), [old.nodeId]).id).toBe(arm.nodeId);
  expect(pickBuildNode(panel.deps, spec(arm.nodeId), [old.nodeId]).id).toBe(arm.nodeId);
});

test("the build settings list each node's CPU type, and refuse a build node of another type", async () => {
  const { cookie } = await createUser(panel, "owner");
  const arm = await node("arm-1", "arm64", true);
  const ra = await node("il-ra", "amd64", true);
  const tlv = await node("il-tlv", "amd64", false);
  const service = seedService(panel, { projectId: seedProject(panel).id, name: "web", nodeIds: [tlv.nodeId] });

  const res = await callOp(panel, builds.getSettings, { serviceId: service.id }, { cookie });
  expect(res.status).toBe(200);
  expect(res.body.targetArches).toEqual(["amd64"]);
  const archByName = Object.fromEntries(res.body.nodes.map((n: { name: string; arch: string | null }) => [n.name, n.arch]));
  expect(archByName).toEqual({ "arm-1": "arm64", "il-ra": "amd64", "il-tlv": "amd64" });

  const refused = await callOp(panel, builds.updateSettings, { serviceId: service.id, buildNodeId: arm.nodeId }, { cookie });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toMatchObject({
    message:
      "arm-1 builds arm64 images, which do not start on this service's amd64 nodes (il-tlv). Pick an amd64 node to build on, or Automatic.",
    details: { field: "buildNodeId", reason: "archMismatch" },
  });
  const taken = await callOp(panel, builds.updateSettings, { serviceId: service.id, buildNodeId: ra.nodeId }, { cookie });
  expect(taken.status).toBe(200);
  expect(taken.body.buildNodeId).toBe(ra.nodeId);
});
