// Reads services with what their screens show (placements with node
// names, live deployment, members, address, live status and usage) and maps
// them to the op shapes ServiceSummary and ServiceDetail.

import { databases as dbOps, OpError, type services as serviceOps } from "@seylo/ops";
import type { Static } from "@sinclair/typebox";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { AgentHub } from "../../agent-hub/hub";
import type { PanelDb } from "../../db/client";
import { deployments, domains, nodes, servicePlacements, services, volumes } from "../../db/schema";
import { normalizeCronSchedule } from "../../jobs/cron-expr";
import { waitingBuilds } from "../builds/slots";
import { serviceImageHealthCheck } from "../deployments/image-health";
import { appPort } from "../domains/lookup";
import { latestCopy, latestTransfer } from "./copies";
import { displaySource } from "./git-url";
import { liveNetworkOf } from "./network";
import { readSpec, restartDelaySeconds, type ServiceSpecJson } from "./spec";
import { runtimeStatus, serviceStatus, serviceUsage } from "./status";

export type ServiceRow = typeof services.$inferSelect;
export type ServiceSummary = Static<typeof serviceOps.ServiceSummary>;
export type ServiceDetail = Static<typeof serviceOps.ServiceDetail>;
type SourceSummary = Static<typeof serviceOps.SourceSummary>;

const activeStatuses = ["queued", "building", "deploying"] as const;
const databaseKinds: ReadonlySet<string> = new Set(dbOps.databaseEngineIds);

/** Names compare without case. */
export function nameKey(name: string): string {
  return name.trim().toLowerCase();
}

export function loadService(db: PanelDb, serviceId: string): ServiceRow {
  const row = db.select().from(services).where(eq(services.id, serviceId)).get();
  if (!row) throw new OpError("NOT_FOUND", "No service with this id.");
  return row;
}

export function nodeNames(db: PanelDb, ids?: readonly string[]): Map<string, string> {
  const rows =
    ids === undefined
      ? db.select({ id: nodes.id, name: nodes.name }).from(nodes).all()
      : ids.length === 0
        ? []
        : db
            .select({ id: nodes.id, name: nodes.name })
            .from(nodes)
            .where(inArray(nodes.id, [...ids]))
            .all();
  return new Map(rows.map((r) => [r.id, r.name]));
}

export function placementsOf(db: PanelDb, serviceIds: readonly string[]) {
  const out = new Map<string, { nodeId: string; nodeName: string; replicas: number }[]>();
  if (serviceIds.length === 0) return out;
  const rows = db
    .select({
      serviceId: servicePlacements.serviceId,
      nodeId: servicePlacements.nodeId,
      replicas: servicePlacements.replicas,
      nodeName: nodes.name,
    })
    .from(servicePlacements)
    .innerJoin(nodes, eq(nodes.id, servicePlacements.nodeId))
    .where(inArray(servicePlacements.serviceId, [...serviceIds]))
    .orderBy(asc(servicePlacements.createdAt))
    .all();
  for (const r of rows) {
    const list = out.get(r.serviceId) ?? [];
    list.push({ nodeId: r.nodeId, nodeName: r.nodeName, replicas: r.replicas });
    out.set(r.serviceId, list);
  }
  return out;
}

export function sourceSummary(row: ServiceRow, spec: ServiceSpecJson): SourceSummary {
  const builder = spec.source.type === "inline" ? "dockerfile" : spec.build.builder;
  if (row.kind === "compose") {
    const source = spec.stack?.source;
    if (!source || source.type === "inline") return { type: "compose", label: "Compose file", branch: null, builder: null };
    return { type: "compose", label: source.type === "github" ? source.repo : gitLabel(source.url), branch: source.branch, builder: null };
  }
  const s = spec.source;
  if (databaseKinds.has(row.kind)) return { type: "database", label: s.type === "image" ? s.image : row.kind, branch: null, builder: null };
  switch (s.type) {
    case "github":
      return { type: "github", label: s.repo, branch: s.branch, builder };
    case "provider":
      return { type: s.provider, label: s.repo, branch: s.branch, builder };
    case "git":
      return { type: "git", label: gitLabel(s.url), branch: s.branch, builder };
    case "image":
      return { type: "image", label: s.image, branch: null, builder: null };
    case "inline":
      return { type: "inline", label: "Dockerfile", branch: null, builder: "dockerfile" };
    case "upload":
      return { type: "upload", label: s.fileName ?? "", branch: null, builder };
    case "none":
      return { type: "none", label: "", branch: null, builder: null };
  }
}

/** "git.example.com/team/app" from any git URL form. */
export function gitLabel(url: string): string {
  const scp = /^git@([^:]+):(.+)$/.exec(url);
  const raw = scp ? `${scp[1]}/${scp[2]}` : url.replace(/^(https|ssh):\/\//, "").replace(/^[^@/]+@/, "");
  return raw.replace(/\.git$/, "");
}

interface Context {
  activeDeploy: Map<string, "queued" | "building" | "deploying">;
  /** Services whose building deploy's build waits for a free build slot. */
  buildWaiting: Set<string>;
  live: Map<string, { id: string; label: string; createdAt: Date }>;
  lastDeployedAt: Map<string, Date>;
  primaryHosts: Map<string, string>;
  placements: Map<string, { nodeId: string; nodeName: string; replicas: number }[]>;
}

function loadContext(db: PanelDb, rows: readonly ServiceRow[]): Context {
  const ids = rows.map((r) => r.id);
  const ctx: Context = {
    activeDeploy: new Map(),
    buildWaiting: new Set(),
    live: new Map(),
    lastDeployedAt: new Map(),
    primaryHosts: new Map(),
    placements: placementsOf(db, ids),
  };
  if (ids.length === 0) return ctx;

  const building = new Map<string, string>();
  for (const d of db
    .select({ id: deployments.id, serviceId: deployments.serviceId, status: deployments.status })
    .from(deployments)
    .where(and(inArray(deployments.serviceId, ids), inArray(deployments.status, [...activeStatuses])))
    .all()) {
    // building/deploying win over queued.
    const prev = ctx.activeDeploy.get(d.serviceId);
    if (!prev || prev === "queued") ctx.activeDeploy.set(d.serviceId, d.status as "queued" | "building" | "deploying");
    if (d.status === "building") building.set(d.id, d.serviceId);
  }
  for (const deploymentId of waitingBuilds(db, [...building.keys()]).keys()) {
    ctx.buildWaiting.add(building.get(deploymentId) as string);
  }

  const liveIds = rows.map((r) => r.liveDeploymentId).filter((id): id is string => id !== null);
  if (liveIds.length > 0) {
    for (const d of db.select().from(deployments).where(inArray(deployments.id, liveIds)).all()) {
      ctx.live.set(d.serviceId, { id: d.id, label: deploymentLabel(d), createdAt: d.createdAt });
      ctx.lastDeployedAt.set(d.serviceId, d.finishedAt ?? d.createdAt);
    }
  }

  for (const d of db
    .select({ serviceId: domains.serviceId, host: domains.host, pathPrefix: domains.pathPrefix, isPrimary: domains.isPrimary })
    .from(domains)
    .where(inArray(domains.serviceId, ids))
    .orderBy(desc(domains.isPrimary), asc(domains.createdAt))
    .all()) {
    // A wildcard (*.example.com) or the catch-all (*) is no address to show or open.
    if (ctx.primaryHosts.has(d.serviceId) || d.host.startsWith("*")) continue;
    ctx.primaryHosts.set(d.serviceId, d.pathPrefix && d.pathPrefix !== "/" ? `${d.host}${d.pathPrefix}` : d.host);
  }
  return ctx;
}

/** Short commit, or the image tag for image sources. */
export function deploymentLabel(d: typeof deployments.$inferSelect): string {
  if (d.commitSha) return d.commitSha.slice(0, 7);
  if (d.imageRef) {
    const ref = d.imageRef;
    const at = ref.lastIndexOf(":");
    const slash = ref.lastIndexOf("/");
    return at > slash ? ref.slice(at + 1) : "latest";
  }
  return `#${d.generation}`;
}

function summarize(agents: AgentHub, row: ServiceRow, ctx: Context): ServiceSummary {
  const spec = readSpec(row.spec);
  const placements = ctx.placements.get(row.id) ?? [];
  const live = ctx.live.get(row.id) ?? null;
  const firstPort = spec.ports[0];
  const usage = serviceUsage(agents, row.id);
  const runs = {
    serviceId: row.id,
    kind: row.kind,
    stopped: row.stopped,
    deployed: row.targetDeploymentId !== null,
    nodeIds: placements.map((p) => p.nodeId),
  };
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    kind: row.kind,
    parentId: row.parentId,
    status: serviceStatus(agents, { ...runs, activeDeploy: ctx.activeDeploy.get(row.id) ?? null }),
    buildWaiting: ctx.activeDeploy.get(row.id) === "building" && ctx.buildWaiting.has(row.id),
    runtimeStatus: runtimeStatus(agents, runs),
    source: sourceSummary(row, spec),
    address: ctx.primaryHosts.get(row.id) ?? (firstPort ? `${row.name}:${firstPort.containerPort}` : null),
    placements,
    cpuPercent: usage.cpuPercent,
    memoryBytes: usage.memoryBytes,
    memoryLimitBytes: usage.memoryLimitBytes ?? spec.resources.memoryLimitBytes,
    liveDeployment: live ? { id: live.id, label: live.label, createdAt: live.createdAt.toISOString() } : null,
    lastDeployedAt: ctx.lastDeployedAt.get(row.id)?.toISOString() ?? null,
    protected: row.protected,
    templateSlug: row.templateSlug,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toSummaries(db: PanelDb, agents: AgentHub, rows: readonly ServiceRow[]): ServiceSummary[] {
  const ctx = loadContext(db, rows);
  return rows.map((row) => summarize(agents, row, ctx));
}

export function toSummary(db: PanelDb, agents: AgentHub, row: ServiceRow): ServiceSummary {
  return toSummaries(db, agents, [row])[0] as ServiceSummary;
}

export function toDetail(db: PanelDb, agents: AgentHub, row: ServiceRow): ServiceDetail {
  const spec = readSpec(row.spec);
  const memberRows = db.select().from(services).where(eq(services.parentId, row.id)).orderBy(asc(services.nameKey)).all();
  const all = toSummaries(db, agents, [row, ...memberRows]);
  const summary = all[0] as ServiceSummary;
  return {
    ...summary,
    stopped: row.stopped,
    generation: Math.max(1, row.generation),
    sourceConfig: displaySource(spec.source),
    build: spec.build,
    container: { ...spec.container, init: spec.container.init ?? "auto" },
    ports: spec.ports,
    appPort: appPort(db, row),
    healthCheck: spec.healthCheck,
    imageHealthCheck: serviceImageHealthCheck(db, row),
    crashPolicy: spec.crashPolicy,
    restartDelaySeconds,
    resources: spec.resources,
    deploy: spec.deploy,
    cron: spec.cron && { ...spec.cron, schedule: normalizeCronSchedule(spec.cron.schedule) },
    stickySessions: spec.stickySessions,
    countryHeader: spec.countryHeader,
    network: spec.network,
    liveNetwork: liveNetworkOf(db, row),
    entryNodeId: entryNodeOf(spec.entryNodeId, summary.placements),
    notes: row.notes,
    members: all.slice(1).map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
      buildWaiting: m.buildWaiting,
      runtimeStatus: m.runtimeStatus,
      liveDeployment: m.liveDeployment,
    })),
    volumes: volumesOf(db, row.id),
    watchPaths: spec.watchPaths,
    dataCopy: latestCopy(db, row.id),
    transfer: latestTransfer(db, row.id),
  };
}

/**
 * The node that takes a load-balanced service's public traffic, when one was
 * chosen and it is still a placement. Null: no entry node, every node takes
 * traffic for its domains and balances over the others (also with one
 * placement, where there is nothing to balance).
 */
export function entryNodeOf(chosen: string | null, placements: readonly { nodeId: string }[]): string | null {
  if (placements.length < 2 || !chosen) return null;
  return placements.some((p) => p.nodeId === chosen) ? chosen : null;
}

/**
 * A service's volumes and file mounts, with the other services that mount
 * each folder (compose members, or services sharing a volume) and, for one
 * that lives in another service's folder, that owner.
 */
export function volumesOf(db: PanelDb, serviceId: string): ServiceDetail["volumes"] {
  const own = db.select().from(volumes).where(eq(volumes.serviceId, serviceId)).orderBy(asc(volumes.name)).all();
  const ownerIds = [...new Set(own.flatMap((v) => (v.ownerServiceId && v.ownerServiceId !== serviceId ? [v.ownerServiceId] : [])))];
  const ownerNames = new Map(
    ownerIds.length === 0
      ? []
      : db
          .select({ id: services.id, name: services.name })
          .from(services)
          .where(inArray(services.id, ownerIds))
          .all()
          .map((r) => [r.id, r.name]),
  );
  return own.map((v) => {
    const folderOwner = v.ownerServiceId ?? serviceId;
    const sharing = db
      .select({ id: services.id, name: services.name, volumeOwner: volumes.ownerServiceId, volumeService: volumes.serviceId })
      .from(volumes)
      .innerJoin(services, eq(services.id, volumes.serviceId))
      .where(eq(volumes.name, v.name))
      .all()
      .filter((r) => r.volumeService !== serviceId && (r.volumeOwner ?? r.volumeService) === folderOwner);
    return {
      id: v.id,
      name: v.name,
      mountPath: v.mountPath,
      kind: v.kind,
      readOnly: v.readOnly,
      sharedWith: sharing.map((r) => ({ id: r.id, name: r.name })),
      owner:
        v.ownerServiceId && v.ownerServiceId !== serviceId
          ? { id: v.ownerServiceId, name: ownerNames.get(v.ownerServiceId) ?? v.ownerServiceId }
          : null,
    };
  });
}

/** Rows of a project in list order: stacks followed by their members, then by name. */
/**
 * A project's services, compose members after their stack. `order` (a
 * person's services.reorder) puts the listed top-level services first in
 * that order; the rest follow by name.
 */
export function projectServiceRows(db: PanelDb, projectId: string, order?: readonly string[] | null): ServiceRow[] {
  const rows = db.select().from(services).where(eq(services.projectId, projectId)).orderBy(asc(services.nameKey)).all();
  const rank = new Map((order ?? []).map((id, i) => [id, i]));
  const top = rows
    .filter((r) => r.parentId === null)
    .sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  const byParent = new Map<string, ServiceRow[]>();
  for (const r of rows) {
    if (r.parentId === null) continue;
    const list = byParent.get(r.parentId) ?? [];
    list.push(r);
    byParent.set(r.parentId, list);
  }
  return top.flatMap((r) => [r, ...(byParent.get(r.id) ?? [])]);
}
