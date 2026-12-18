// Volumes shared between standalone services (0.2.30): one service mounts a
// volume another owns. The rules keep both on one node and in one project,
// and refuse every change that would leave one of them with an empty folder
// or delete data another service still uses.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { backups as backupOps, files as filesOps, services as serviceOps } from "@seylo/ops";
import { and, eq } from "drizzle-orm";
import { grants, volumes } from "../src/db/schema";
import { compileDesiredState } from "../src/desired";
import { callOp, createUser, grant, type TestPanel, testPanel } from "./helpers";
import { fakeAgent, seedNode, seedProject, seedService } from "./seed-helpers";

let panel: TestPanel;
let cookie: string;
let nodeA: string;
let nodeB: string;
let projectId: string;
let admin: string;
let builder: string;

const share = (readOnly = false) => ({ name: "builds", mountPath: "/data/builds", ownerServiceId: admin, readOnly });

beforeEach(async () => {
  panel = testPanel();
  cookie = (await createUser(panel, "owner")).cookie;
  nodeA = seedNode(panel, { name: "a" }).id;
  nodeB = seedNode(panel, { name: "b" }).id;
  projectId = seedProject(panel, "studio").id;
  admin = seedService(panel, { projectId, name: "admin", nodeIds: [nodeA], deployed: true }).id;
  builder = seedService(panel, { projectId, name: "builder", ports: [], nodeIds: [nodeA], deployed: true }).id;
  const own = await callOp(
    panel,
    serviceOps.setVolumes,
    { serviceId: admin, volumes: [{ name: "builds", mountPath: "/data/builds" }] },
    { cookie },
  );
  expect(own.status).toBe(200);
});
afterEach(() => panel.close());

async function mount(
  serviceId = builder,
  volume: { name: string; mountPath: string; readOnly?: boolean; ownerServiceId?: string } = share(),
  as = cookie,
) {
  return callOp(panel, serviceOps.setVolumes, { serviceId, volumes: [volume] }, { cookie: as });
}

describe("mounting another service's volume", () => {
  test("both sides show it, and the node gets the owner's folder", async () => {
    const res = await mount(builder, share(true));
    expect(res.status).toBe(200);

    const b = await callOp(panel, serviceOps.get, { serviceId: builder }, { cookie });
    expect(b.body.volumes).toMatchObject([
      { name: "builds", mountPath: "/data/builds", readOnly: true, owner: { id: admin, name: "admin" }, sharedWith: [{ name: "admin" }] },
    ]);
    const a = await callOp(panel, serviceOps.get, { serviceId: admin }, { cookie });
    expect(a.body.volumes).toMatchObject([{ name: "builds", owner: null, sharedWith: [{ id: builder, name: "builder" }] }]);

    const state = compileDesiredState(panel.deps.db, nodeA, {
      revision: 1n,
      secrets: panel.deps.secrets,
      contributors: panel.deps.agents.desired.contributors(),
    });
    const spec = state.services.find((s) => s.id === builder);
    expect(spec?.volumes).toMatchObject([{ name: "builds", containerPath: "/data/builds", ownerServiceId: admin, readOnly: true }]);
    const owner = state.services.find((s) => s.id === admin);
    expect(owner?.volumes[0]?.ownerServiceId ?? "").toBe("");
  });

  test("volumeChoices lists the project's own volumes and why one cannot be mounted", async () => {
    const far = seedService(panel, { projectId, name: "far", nodeIds: [nodeB] }).id;
    const choices = await callOp(panel, serviceOps.volumeChoices, { serviceId: far }, { cookie });
    expect(choices.status).toBe(200);
    expect(choices.body.choices ?? choices.body).toMatchObject([
      { ownerServiceId: admin, ownerName: "admin", name: "builds", mountPath: "/data/builds", mounted: false, blockedBy: "otherNode" },
    ]);
    await mount();
    const mine = await callOp(panel, serviceOps.volumeChoices, { serviceId: builder }, { cookie });
    expect(mine.body.choices ?? mine.body).toMatchObject([{ name: "builds", mounted: true, blockedBy: null }]);
  });

  test("refuses another node, two nodes, another project, a stack member and a chain", async () => {
    const far = seedService(panel, { projectId, name: "far", nodeIds: [nodeB] }).id;
    expect((await mount(far)).body.error).toMatchObject({ code: "CONFLICT", details: { reason: "otherNode" } });

    const spread = seedService(panel, { projectId, name: "spread", nodeIds: [nodeA, nodeB] }).id;
    // setVolumes' own rule comes first: services with volumes run on one node.
    expect((await mount(spread)).body.error.code).toBe("CONFLICT");

    const other = seedService(panel, { projectId: seedProject(panel, "other").id, name: "elsewhere", nodeIds: [nodeA] }).id;
    expect((await mount(other)).body.error).toMatchObject({ code: "CONFLICT", details: { reason: "kind" } });

    const postgres = seedService(panel, { projectId, name: "pg", kind: "postgres", nodeIds: [nodeA] }).id;
    expect((await mount(postgres)).body.error).toMatchObject({ code: "CONFLICT", details: { reason: "kind" } });

    expect((await mount()).status).toBe(200);
    const third = seedService(panel, { projectId, name: "third", nodeIds: [nodeA] }).id;
    const chain = await mount(third, { name: "builds", mountPath: "/in", ownerServiceId: builder, readOnly: false });
    expect(chain.body.error).toMatchObject({ code: "BAD_REQUEST", details: { reason: "noVolume" } });
    expect(chain.body.error.message).toContain("mount admin's volume instead");

    const missing = await mount(third, { name: "nope", mountPath: "/in", ownerServiceId: admin, readOnly: false });
    expect(missing.body.error).toMatchObject({ code: "BAD_REQUEST", details: { reason: "noVolume" } });
  });

  test("needs services.update on the owner", async () => {
    const member = await createUser(panel, "member");
    grant(panel, member.user.id, "service", builder, ["services.view", "services.update"]);
    grant(panel, member.user.id, "service", admin, ["services.view"]);
    const denied = await mount(builder, share(), member.cookie);
    expect(denied.body.error).toMatchObject({ code: "FORBIDDEN", details: { reason: "access" } });
    const choices = await callOp(panel, serviceOps.volumeChoices, { serviceId: builder }, { cookie: member.cookie });
    expect(choices.body.choices ?? choices.body).toMatchObject([{ name: "builds", blockedBy: "access" }]);

    panel.deps.db
      .update(grants)
      .set({ actions: ["services.view", "services.update"] })
      .where(and(eq(grants.userId, member.user.id), eq(grants.scopeId, admin)))
      .run();
    expect((await mount(builder, share(), member.cookie)).status).toBe(200);
  });
});

describe("what could lose data", () => {
  beforeEach(async () => {
    expect((await mount()).status).toBe(200);
  });

  test("the owner cannot drop the volume, the borrower cannot swap it for its own", async () => {
    const drop = await callOp(panel, serviceOps.setVolumes, { serviceId: admin, volumes: [] }, { cookie });
    expect(drop.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "sharedVolume" } });
    expect(drop.body.error.message).toContain("builder");

    const swap = await mount(builder, { name: "builds", mountPath: "/data/builds" } as never);
    expect(swap.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "sharedVolume" } });
  });

  test("deleting the owner is refused; deleting the borrower leaves the owner's volume", async () => {
    const del = await callOp(panel, serviceOps.remove, { serviceId: admin, confirmName: "admin" }, { cookie });
    expect(del.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "sharedVolume" } });
    expect(panel.deps.db.select().from(volumes).where(eq(volumes.serviceId, builder)).all()).toHaveLength(1);

    expect((await callOp(panel, serviceOps.remove, { serviceId: builder, confirmName: "builder" }, { cookie })).status).toBe(200);
    expect(panel.deps.db.select().from(volumes).where(eq(volumes.serviceId, admin)).all()).toMatchObject([{ name: "builds" }]);
    expect((await callOp(panel, serviceOps.remove, { serviceId: admin, confirmName: "admin" }, { cookie })).status).toBe(200);
  });

  test("unmounting keeps the owner's data and lets it go again", async () => {
    expect((await callOp(panel, serviceOps.setVolumes, { serviceId: builder, volumes: [] }, { cookie })).status).toBe(200);
    expect(panel.deps.db.select().from(volumes).where(eq(volumes.serviceId, admin)).all()).toHaveLength(1);
    expect((await callOp(panel, serviceOps.setVolumes, { serviceId: admin, volumes: [] }, { cookie })).status).toBe(200);
  });

  test("neither side moves to another node or project", async () => {
    for (const serviceId of [admin, builder]) {
      const move = await callOp(panel, serviceOps.move, { serviceId, toNodeId: nodeB }, { cookie });
      expect(move.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "sharedVolume" } });
      const impact = await callOp(panel, serviceOps.moveImpact, { serviceId }, { cookie });
      expect(impact.body.blocker).toMatchObject({ reason: "sharedVolume" });

      const target = seedProject(panel).id;
      const project = await callOp(panel, serviceOps.moveProject, { serviceId, projectId: target, confirm: true }, { cookie });
      expect(project.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "sharedVolume" } });

      const placements = await callOp(
        panel,
        serviceOps.setPlacements,
        { serviceId, placements: [{ nodeId: nodeB, replicas: 1 }] },
        { cookie },
      );
      expect(placements.body.error.code).toBe("CONFLICT");
    }
  });

  test("the borrower backs it up from the owner only", async () => {
    const volumeId = panel.deps.db.select().from(volumes).where(eq(volumes.serviceId, builder)).get()?.id as string;
    const policy = await callOp(
      panel,
      backupOps.createPolicy,
      { serviceId: builder, destinationId: "abcdefghijklmnop", target: "volume", volumeId, schedule: "0 3 * * *" },
      { cookie },
    );
    expect(policy.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "sharedVolume" } });
    expect(policy.body.error.message).toContain("Back it up from admin");
  });

  test("a clone of the borrower gets a volume of its own, and says so", async () => {
    const preview = await callOp(panel, serviceOps.clonePreview, { serviceId: builder }, { cookie });
    expect(preview.status).toBe(200);
    expect(preview.body.volumes).toMatchObject([{ name: "builds", mountPath: "/data/builds", sharedFrom: "admin" }]);
    const clone = await callOp(panel, serviceOps.clone, { serviceId: builder, projectId, nodeId: nodeA, data: "empty" }, { cookie });
    expect(clone.body.error).toBeUndefined();
    const rows = panel.deps.db.select().from(volumes).where(eq(volumes.serviceId, clone.body.service.id)).all();
    expect(rows).toMatchObject([{ name: "builds", mountPath: "/data/builds", ownerServiceId: null }]);
  });
});

describe("review: what else could change the owner's data", () => {
  test("turning a read-only mount read-write needs services.update on the owner again", async () => {
    expect((await mount(builder, share(true))).status).toBe(200);
    const member = await createUser(panel, "member");
    grant(panel, member.user.id, "service", builder, ["services.view", "services.update"]);
    grant(panel, member.user.id, "service", admin, ["services.view"]);
    // Moving the mount stays the borrower's business; writing into the owner's folder does not.
    const moved = await mount(builder, { ...share(true), mountPath: "/jobs" }, member.cookie);
    expect(moved.status).toBe(200);
    const flipped = await mount(builder, { ...share(false), mountPath: "/jobs" }, member.cookie);
    expect(flipped.body.error).toMatchObject({ code: "FORBIDDEN", details: { reason: "access" } });
    const row = panel.deps.db.select().from(volumes).where(eq(volumes.serviceId, builder)).get();
    expect(row?.readOnly).toBe(true);
  });

  test("Files writes nothing through a read-only mount, and still reads", async () => {
    expect((await mount(builder, share(true))).status).toBe(200);
    const write = await callOp(
      panel,
      filesOps.write,
      { serviceId: builder, volume: "builds", path: "in/x.json", content: "{}", encoding: "utf8" },
      { cookie },
    );
    expect(write.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "readOnly" } });
    expect(write.body.error.message).toContain("from admin");
    const chmod = await callOp(panel, filesOps.chmod, { serviceId: builder, volume: "builds", path: "", mode: 0o777 }, { cookie });
    expect(chmod.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "readOnly" } });
  });

  test("a folder that is being filled by a clone's copy is never mounted, nor a clone being filled turned into a borrower", async () => {
    fakeAgent(panel, nodeA, {}, ["exportVolume", "importVolume"]);
    const copied = await callOp(panel, serviceOps.clone, { serviceId: admin, projectId, nodeId: nodeA, data: "copy" }, { cookie });
    expect(copied.body.error).toBeUndefined();
    expect(copied.body.dataCopy).toMatchObject({ status: "queued", volumes: ["builds"] });
    const clone = copied.body.service.id as string;
    // Its own volume is about to be emptied and filled: no one mounts it meanwhile.
    const intoClone = await mount(builder, { name: "builds", mountPath: "/data/builds", ownerServiceId: clone, readOnly: false });
    expect(intoClone.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "copying" } });
    // Nor does the clone drop its volume and mount admin's, which the copy would then empty.
    expect((await mount(clone, { name: "other", mountPath: "/other", readOnly: false })).status).toBe(200);
    const swapped = await callOp(
      panel,
      serviceOps.setVolumes,
      { serviceId: clone, volumes: [{ name: "builds", mountPath: "/data/builds", ownerServiceId: admin, readOnly: false }] },
      { cookie },
    );
    expect(swapped.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "copying" } });
  });

  test("an owner that was never deployed is deployed first", async () => {
    const fresh = seedService(panel, { projectId, name: "fresh", nodeIds: [nodeA] }).id;
    expect((await mount(fresh, { name: "out", mountPath: "/out", readOnly: false })).status).toBe(200);
    const refused = await mount(builder, { name: "out", mountPath: "/out", ownerServiceId: fresh, readOnly: false });
    expect(refused.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "notDeployed" } });
    const choices = await callOp(panel, serviceOps.volumeChoices, { serviceId: builder }, { cookie });
    expect((choices.body.choices as { ownerName: string; blockedBy: string | null }[]).find((c) => c.ownerName === "fresh")).toMatchObject({
      blockedBy: "notDeployed",
    });
  });

  test("volumeChoices calls a name already mounted from another service taken", async () => {
    const other = seedService(panel, { projectId, name: "other", nodeIds: [nodeA], deployed: true }).id;
    expect((await mount(other, { name: "builds", mountPath: "/b", readOnly: false })).status).toBe(200);
    expect((await mount()).status).toBe(200);
    const choices = await callOp(panel, serviceOps.volumeChoices, { serviceId: builder }, { cookie });
    expect(choices.body.choices).toMatchObject([
      { ownerName: "admin", name: "builds", mounted: true, blockedBy: null },
      { ownerName: "other", name: "builds", mounted: false, blockedBy: "nameTaken" },
    ]);
    const swap = await mount(builder, { name: "builds", mountPath: "/data/builds", ownerServiceId: other, readOnly: false });
    expect(swap.body.error).toMatchObject({ code: "CONFLICT", details: { reason: "sharedVolume" } });
    expect(swap.body.error.message).toContain("then mount the other one");
  });
});
