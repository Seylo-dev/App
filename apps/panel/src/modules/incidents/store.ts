// Reading and writing incident rows, and the views the ops return. Every
// change publishes an invalidate on the panel topic so open pages and the
// sidebar badge follow without polling.

import type { incidents as incidentOps } from "@seylo/ops";
import { and, desc, eq, gte, isNull } from "drizzle-orm";
import type { PanelDb } from "../../db/client";
import { type IncidentFirstLook, type IncidentTimelineEntry, incidentEvidence, incidentNodes, incidents, nodes } from "../../db/schema";
import type { Deps } from "../../deps";

export type IncidentRow = typeof incidents.$inferSelect;
export type IncidentNodeRow = typeof incidentNodes.$inferSelect;

/** At most this many first looks are kept per incident: the first one and the newest. */
const maxFirstLooks = 48;
const maxLogEntries = 200;

export const incidentOpIds = ["incidents.list", "incidents.get", "incidents.status"];

export function publishIncidents(deps: Pick<Deps, "live">): void {
  deps.live.publish("panel", { type: "invalidate", ops: incidentOpIds });
}

export function incidentRow(db: PanelDb, incidentId: string): IncidentRow | undefined {
  return db.select().from(incidents).where(eq(incidents.id, incidentId)).get();
}

export function nodesOf(db: PanelDb, incidentId: string): IncidentNodeRow[] {
  return db.select().from(incidentNodes).where(eq(incidentNodes.incidentId, incidentId)).orderBy(incidentNodes.lastSeenAt).all();
}

/** The ongoing incident the node is away in, if any. */
export function ongoingFor(db: PanelDb, nodeId: string): { incident: IncidentRow; node: IncidentNodeRow } | undefined {
  const row = db
    .select({ incident: incidents, node: incidentNodes })
    .from(incidentNodes)
    .innerJoin(incidents, eq(incidents.id, incidentNodes.incidentId))
    .where(and(eq(incidentNodes.nodeId, nodeId), eq(incidents.status, "ongoing"), isNull(incidentNodes.backAt)))
    .get();
  return row ?? undefined;
}

/**
 * An ongoing incident that started close enough to `since` to be the same
 * event (one provider outage takes several nodes down within a minute or
 * two): a node going away then joins it instead of opening another.
 */
export function groupCandidate(db: PanelDb, since: number, windowMs = 5 * 60_000): IncidentRow | undefined {
  return db
    .select()
    .from(incidents)
    .where(and(eq(incidents.status, "ongoing"), gte(incidents.startedAt, new Date(since - windowMs))))
    .orderBy(desc(incidents.startedAt))
    .all()
    .find((row) => Math.abs(row.startedAt.getTime() - since) <= windowMs);
}

export function appendLog(db: PanelDb, incidentId: string, entry: Omit<IncidentTimelineEntry, "at"> & { at?: Date }): void {
  const row = incidentRow(db, incidentId);
  if (!row) return;
  const log = [...row.log, { at: (entry.at ?? new Date()).toISOString(), text: entry.text, tone: entry.tone, nodeId: entry.nodeId }];
  log.sort((a, b) => a.at.localeCompare(b.at));
  db.update(incidents)
    .set({ log: log.slice(-maxLogEntries) })
    .where(eq(incidents.id, incidentId))
    .run();
}

export function appendFirstLook(db: PanelDb, incidentId: string, look: IncidentFirstLook): void {
  const row = incidentRow(db, incidentId);
  if (!row) return;
  const looks = [...row.firstLooks, look];
  const kept = looks.length > maxFirstLooks ? [looks[0] as IncidentFirstLook, ...looks.slice(-(maxFirstLooks - 1))] : looks;
  db.update(incidents).set({ firstLooks: kept }).where(eq(incidents.id, incidentId)).run();
}

/** "il-tlv", "il-tlv and il-ra", "il-tlv, il-ra and 2 more". */
export function nodeNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "A node";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/** The title before there is a verdict: what the panel saw. */
export function provisionalTitle(kind: IncidentRow["kind"], names: readonly string[]): string {
  const who = nodeNames(names);
  if (kind === "reboot") return `${who} restarted`;
  if (kind === "agent_down") return `${who}: the agent stopped, the machine still answers`;
  return `${who} stopped answering`;
}

/** The node's name now, or the one it had. */
function nameNow(db: PanelDb, row: IncidentNodeRow): string {
  return db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, row.nodeId)).get()?.name ?? row.nodeName;
}

export function summaryOf(db: PanelDb, row: IncidentRow, nodeRows = nodesOf(db, row.id)): incidentOps.IncidentSummary {
  return {
    id: row.id,
    status: row.status,
    kind: row.kind,
    title: row.title,
    nodes: nodeRows.map((n) => ({ id: n.nodeId, name: nameNow(db, n), backAt: n.backAt?.toISOString() ?? null, rebooted: n.rebooted })),
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    cause: row.cause ?? null,
    causeLabel: row.causeLabel ?? null,
    confidence: row.confidence ?? null,
    analysis: row.analysis,
  };
}

export function incidentView(db: PanelDb, row: IncidentRow): incidentOps.Incident {
  const evidence = db
    .select()
    .from(incidentEvidence)
    .where(eq(incidentEvidence.incidentId, row.id))
    .orderBy(incidentEvidence.ranAt, incidentEvidence.id)
    .all();
  return {
    ...summaryOf(db, row),
    detectedAt: row.detectedAt.toISOString(),
    verdict: row.verdict ?? null,
    analysisError: row.analysisError ?? null,
    analyzedAt: row.analyzedAt?.toISOString() ?? null,
    model: row.model ?? null,
    checksRun: row.checksRun,
    costUsd: Math.round(row.costMicroUsd / 10_000) / 100,
    firstLooks: row.firstLooks,
    evidence: evidence.map((e) => ({
      id: e.id,
      nodeId: e.nodeId,
      check: e.check,
      status: e.status,
      finding: e.finding,
      output: e.output,
      truncated: e.truncated,
      since: e.since?.toISOString() ?? null,
      until: e.until?.toISOString() ?? null,
      ranAt: e.ranAt.toISOString(),
    })),
    traffic: row.traffic,
    log: row.log,
  };
}

/** Ongoing incidents, for the sidebar. */
export function ongoingCount(db: PanelDb): number {
  return db.select({ id: incidents.id }).from(incidents).where(eq(incidents.status, "ongoing")).all().length;
}
