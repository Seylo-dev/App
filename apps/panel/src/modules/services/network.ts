// A service's network (0.2.30): "project" (the project's private network,
// as always) or "none" (docker --network none: loopback only). Stored in
// services.spec.network, snapshotted by every deploy (RunSettings.network),
// and sent as ContainerConfig.network only to agents that advertised
// service.network-none.v1: an older agent would ignore the field and run
// the container on the project network, which is the one thing "none"
// must never do.
//
// A service without a network has nothing anyone could connect to, so the
// panel refuses what needs a path to the container: domains, ports, IP:port
// access, a Cloudflare tunnel, previews and TCP or HTTP health checks.

import { OpError, type services as serviceOps } from "@seylo/ops";
import { and, eq, inArray } from "drizzle-orm";
import type { AgentHub } from "../../agent-hub/hub";
import type { PanelDb } from "../../db/client";
import { cloudflareTunnels, deployments, domains, nodes, portExposures, servicePlacements, services } from "../../db/schema";
import { nodeHasCapability } from "../databases/capability";
import { panelServiceId } from "../nodes/panel-service";
import type { ServiceRow } from "./rows";
import { type NetworkMode, readRunSettings, readSpec } from "./spec";

/** Agents that run ContainerConfig.network NONE (reconcile.NetworkNoneCapability). */
export const networkNoneCapability = "service.network-none.v1";

/** Kinds that can run without a network: the rest need theirs (databases are dumped and reached over it, Boxes through the edge). */
export const isolatableKinds: ReadonlySet<string> = new Set(["app", "cron"]);

type NetworkBlock = (typeof serviceOps.NetworkBlock)["anyOf"][number]["const"];

export function networkOf(row: Pick<ServiceRow, "spec">): NetworkMode {
  return readSpec(row.spec).network;
}

/** The network of the version that runs or rolls out (the target deployment's snapshot); null before the first deploy. */
export function liveNetworkOf(db: PanelDb, row: Pick<ServiceRow, "spec" | "targetDeploymentId">): NetworkMode | null {
  if (!row.targetDeploymentId) return null;
  const target = db
    .select({ runSettings: deployments.runSettings })
    .from(deployments)
    .where(eq(deployments.id, row.targetDeploymentId))
    .get();
  if (!target) return null;
  return readRunSettings(target.runSettings, readSpec(row.spec)).network;
}

/**
 * Refuses (CONFLICT, reason noNetwork) a change that needs a path to the
 * container while the service is set to run without a network. `what` says
 * what was asked: "a domain", "a port", ...
 */
export function assertHasNetwork(db: PanelDb, serviceId: string, what: string): void {
  const row = db.select({ name: services.name, spec: services.spec }).from(services).where(eq(services.id, serviceId)).get();
  if (row) assertRowHasNetwork(row, what);
}

/** assertHasNetwork for a row already read. */
export function assertRowHasNetwork(row: Pick<ServiceRow, "name" | "spec">, what: string): void {
  if (readSpec(row.spec).network !== "none") return;
  throw new OpError(
    "CONFLICT",
    `${row.name} runs without a network, so nothing can reach it: ${what} would never work. Turn its network on first (Advanced tab, Network).`,
    { reason: "noNetwork" },
  );
}

/** Names of the service's nodes whose agent cannot run a container without a network. */
export function nodesWithoutIsolation(db: PanelDb, agents: Pick<AgentHub, "capabilities"> | null, nodeIds: readonly string[]): string[] {
  const missing = nodeIds.filter((id) => !nodeHasCapability(db, agents, id, networkNoneCapability));
  if (missing.length === 0) return [];
  const names = new Map(
    db
      .select({ id: nodes.id, name: nodes.name })
      .from(nodes)
      .where(inArray(nodes.id, missing))
      .all()
      .map((n) => [n.id, n.name]),
  );
  return missing.map((id) => names.get(id) ?? id);
}

/**
 * Refuses (CONFLICT, reason agentTooOld) placing a service without a network
 * on nodes whose agent cannot run it so: it would get the project network
 * there instead.
 */
export function assertNodesIsolate(
  db: PanelDb,
  agents: Pick<AgentHub, "capabilities"> | null,
  row: Pick<ServiceRow, "name" | "spec">,
  nodeIds: readonly string[],
  field?: string,
): void {
  if (networkOf(row) !== "none") return;
  const old = nodesWithoutIsolation(db, agents, nodeIds);
  if (old.length === 0) return;
  throw new OpError(
    "CONFLICT",
    `${row.name} runs without a network, and the agent on ${old.join(", ")} cannot run a container without one yet (it would join the project network). Update the node first.`,
    { reason: "agentTooOld", ...(field ? { field } : {}) },
  );
}

export function placementNodes(db: PanelDb, serviceId: string): string[] {
  return db
    .select({ nodeId: servicePlacements.nodeId })
    .from(servicePlacements)
    .where(eq(servicePlacements.serviceId, serviceId))
    .all()
    .map((p) => p.nodeId);
}

/** What keeps a service from running without a network, each with what to do about it. */
export function networkBlockers(db: PanelDb, row: ServiceRow): { block: NetworkBlock; message: string }[] {
  const spec = readSpec(row.spec);
  const out: { block: NetworkBlock; message: string }[] = [];
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const domainCount = db.select({ id: domains.id }).from(domains).where(eq(domains.serviceId, row.id)).all().length;
  if (domainCount > 0) out.push({ block: "domains", message: `remove its ${count(domainCount, "domain", "domains")} (Domains tab)` });
  if (spec.ports.length > 0)
    out.push({
      block: "ports",
      message: `remove its ${count(spec.ports.length, "port", "ports")} (Advanced tab, Container)`,
    });
  const exposures = db
    .select({ kind: portExposures.kind })
    .from(portExposures)
    .where(and(eq(portExposures.serviceId, row.id), inArray(portExposures.kind, ["first_run", "timed"])))
    .all();
  if (exposures.length > 0) out.push({ block: "exposures", message: "close its IP:port access and timed exposes" });
  const tunnel = db
    .select({ enabled: cloudflareTunnels.enabled })
    .from(cloudflareTunnels)
    .where(eq(cloudflareTunnels.serviceId, row.id))
    .get();
  if (tunnel?.enabled) out.push({ block: "tunnel", message: "turn its Cloudflare tunnel off" });
  if (spec.previews.enabled) out.push({ block: "previews", message: "turn its pull request previews off" });
  const probe = spec.healthCheck?.probe.type;
  if (probe === "tcp" || probe === "http")
    out.push({
      block: "healthCheck",
      message: `change its ${probe.toUpperCase()} health check to a command, or to none (Advanced tab, Health check)`,
    });
  return out;
}

/** Why the kind of service cannot run without a network, or null. */
function kindBlock(row: ServiceRow): string | null {
  if (row.id === panelServiceId || row.protected) return `${row.name} is protected and keeps its network.`;
  if (row.parentId) return `${row.name} belongs to a compose stack: set network_mode: none on it in the stack's compose file instead.`;
  if (row.kind === "compose")
    return "A compose stack has no network of its own: set network_mode: none on its members in the compose file.";
  if (readSpec(row.spec).preview) return `${row.name} is a pull request preview; it follows its service.`;
  if (!isolatableKinds.has(row.kind)) return `A ${row.kind} service needs its network; only app and cron services can run without one.`;
  return null;
}

/** Every refusal of setNetwork "none" that needs no change made (also the precheck before a model's call is held). */
export function checkIsolation(db: PanelDb, agents: Pick<AgentHub, "capabilities"> | null, row: ServiceRow): void {
  const kind = kindBlock(row);
  if (kind) throw new OpError("CONFLICT", kind, { reason: "kind", field: "network" });
  const blockers = networkBlockers(db, row);
  if (blockers.length > 0) {
    const steps = blockers.map((b) => b.message);
    const joined = steps.length === 1 ? steps[0] : `${steps.slice(0, -1).join(", ")} and ${steps.at(-1)}`;
    throw new OpError("CONFLICT", `A service without a network cannot be reached at all, so first ${joined}.`, {
      reason: "inUse",
      field: "network",
      blockers: blockers.map((b) => b.block).join(","),
    });
  }
  assertNodesIsolate(
    db,
    agents,
    { name: row.name, spec: { ...readSpec(row.spec), network: "none" } },
    placementNodes(db, row.id),
    "network",
  );
}
