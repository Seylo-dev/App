// Build settings of a service and the panel-wide build queue. Builds
// themselves run as part of a deploy (deployments/engine.ts).

import { builds as buildOps, OpError } from "@seylo/ops";
import { and, asc, eq, inArray } from "drizzle-orm";
import { builds, deployments, nodes, projects, services } from "../../db/schema";
import { implement } from "../../ops/implement";
import { archMismatchMessage, archOf, hasBuildx, targetArches } from "../deployments/source";
import { defineModule } from "../module";
import { publishService, updateSpec } from "../services/ops";
import { loadService, placementsOf } from "../services/rows";
import { readSpec } from "../services/spec";
import { buildQueue, buildSlotLimits, queueOrder } from "./slots";

const queue = implement(buildOps.queue, (input, ctx) => {
  const rows = ctx.db
    .select({
      id: builds.id,
      deploymentId: builds.deploymentId,
      nodeId: builds.nodeId,
      builder: builds.builder,
      status: builds.status,
      createdAt: builds.createdAt,
      startedAt: builds.startedAt,
      serviceId: services.id,
      serviceName: services.name,
      projectId: projects.id,
      projectName: projects.name,
      commitSha: deployments.commitSha,
      nodeName: nodes.name,
    })
    .from(builds)
    .innerJoin(deployments, eq(deployments.id, builds.deploymentId))
    .innerJoin(services, eq(services.id, deployments.serviceId))
    .innerJoin(projects, eq(projects.id, services.projectId))
    .leftJoin(nodes, eq(nodes.id, builds.nodeId))
    .where(
      input.nodeId
        ? and(inArray(builds.status, ["queued", "running"]), eq(builds.nodeId, input.nodeId))
        : inArray(builds.status, ["queued", "running"]),
    )
    // The order the nodes take them in, so a node's queued builds read top to bottom by position.
    .orderBy(...queueOrder)
    .all()
    .filter((r) => ctx.access.can("services.view", { type: "service", id: r.serviceId }));
  // Places count every queued build of the node, also the ones the caller cannot view.
  const { places } = buildQueue(ctx.db, input.nodeId ? [input.nodeId] : undefined);
  return {
    builds: rows.map((r) => {
      const place = r.status === "queued" ? places.get(r.id) : undefined;
      return {
        id: r.id,
        deploymentId: r.deploymentId,
        serviceId: r.serviceId,
        serviceName: r.serviceName,
        projectId: r.projectId,
        projectName: r.projectName,
        nodeId: r.nodeId,
        nodeName: r.nodeName,
        builder: r.builder,
        status: r.status,
        position: place?.position ?? null,
        waiting: place?.waiting ?? false,
        commitSha: r.commitSha,
        queuedAt: r.createdAt.toISOString(),
        startedAt: r.startedAt?.toISOString() ?? null,
      };
    }),
  };
});

function buildNodes(ctx: Parameters<typeof queue.run>[1]) {
  const slots = buildQueue(ctx.db).nodes;
  const rows = ctx.db
    .select({ id: nodes.id, name: nodes.name, canBuild: nodes.canBuild, facts: nodes.facts })
    .from(nodes)
    .orderBy(asc(nodes.name))
    .all();
  // The limit pickBuildNode compares free slots by, so the Deployments page names the node it picks.
  const limits = buildSlotLimits(
    ctx.db,
    rows.map((n) => n.id),
  );
  // hasBuildx: the same rule pickBuildNode and updateSettings use, so the picker shows what they refuse.
  return rows.map(({ facts, ...n }) => {
    const s = slots.get(n.id);
    const queued = s ? s.running + s.queued : 0;
    const waiting = s?.waiting ?? 0;
    return {
      ...n,
      // The rule pickBuildNode keeps builds on: a node of the service's CPU type.
      arch: archOf(ctx, { id: n.id, facts }),
      online: ctx.agents.isOnline(n.id),
      hasBuildx: hasBuildx(ctx, n.id),
      queued,
      running: queued - waiting,
      waiting,
      buildsAtOnce: limits.get(n.id) ?? 1,
    };
  });
}

const getSettings = implement(buildOps.getSettings, (input, ctx) => {
  const row = loadService(ctx.db, input.serviceId);
  const placed = (placementsOf(ctx.db, [row.id]).get(row.id) ?? []).map((p) => p.nodeId);
  return {
    settings: readSpec(row.spec).build,
    nodes: buildNodes(ctx),
    targetArches: targetArches(ctx, placed).map((a) => a.arch),
  };
});

const updateSettings = implement(buildOps.updateSettings, (input, ctx) => {
  const row = loadService(ctx.db, input.serviceId);
  if (row.kind !== "app" && row.kind !== "cron") throw new OpError("CONFLICT", `A ${row.kind} service is not built.`);
  // The node it has already is not checked again: that would refuse every other change, and its deploys say why they stop.
  if (input.buildNodeId && input.buildNodeId !== readSpec(row.spec).build.buildNodeId) {
    const node = ctx.db.select().from(nodes).where(eq(nodes.id, input.buildNodeId)).get();
    if (!node) throw new OpError("NOT_FOUND", "No node with this id.", { field: "buildNodeId" });
    if (!node.canBuild) throw new OpError("BAD_REQUEST", `${node.name} does not have Can build on.`, { field: "buildNodeId" });
    // Its images would not start where the service runs, so every deploy would stop on it (pickBuildNode).
    const placed = (placementsOf(ctx.db, [row.id]).get(row.id) ?? []).map((p) => p.nodeId);
    const arches = targetArches(ctx, placed);
    const nodeArch = archOf(ctx, node);
    if (arches.length === 1 && arches[0] && nodeArch !== arches[0].arch) {
      throw new OpError("BAD_REQUEST", archMismatchMessage(node.name, nodeArch, arches[0]), {
        field: "buildNodeId",
        reason: "archMismatch",
      });
    }
    // Every deploy would stop on it (pickBuildNode): say so now, not at the next deploy.
    if (!hasBuildx(ctx, node.id)) {
      throw new OpError("BAD_REQUEST", `${node.name} has no docker buildx. Install docker-buildx-plugin on it.`, { field: "buildNodeId" });
    }
  }
  const { serviceId: _, ...changes } = input;
  const defined = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
  const next = updateSpec(ctx, row.id, (spec) => {
    const build = { ...spec.build, ...defined };
    if (spec.source.type === "inline") build.builder = "dockerfile";
    return { ...spec, build };
  });
  publishService(ctx, row);
  return readSpec(next.spec).build;
});

export default defineModule({ name: "builds", ops: [queue, getSettings, updateSettings] });
