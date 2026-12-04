// Incident op handlers: the list with its 30-day stats, one incident, the
// sidebar's glance, analyzing again, closing one for a node that is gone,
// and Settings > Incidents.

import { incidents as incidentOps, OpError } from "@seylo/ops";
import type { Static } from "@sinclair/typebox";
import { and, desc, eq, gte, inArray, ne } from "drizzle-orm";
import { incidentNodes, incidents, nodes } from "../../db/schema";
import { implement, type OpContext } from "../../ops/implement";
import { setSetting } from "../../settings";
import { readAiSettings } from "../ai/keys";
import { monthSpendUsd } from "../ai/store";
import { analyzeJobType } from "./detect";
import { readIncidentSettings, type StoredIncidentSettings } from "./settings";
import { appendLog, incidentRow, incidentView, nodesOf, ongoingCount, publishIncidents, summaryOf } from "./store";

const day = 24 * 3600_000;

function principalName(ctx: OpContext): string {
  const p = ctx.principal;
  return p.type === "anonymous" ? "someone" : p.user.name || p.user.email;
}

function getRow(ctx: OpContext, incidentId: string) {
  const row = incidentRow(ctx.db, incidentId);
  if (!row) throw new OpError("NOT_FOUND", "No such incident.");
  return row;
}

/** Length of the union of [start, end) intervals. */
export function unionMs(intervals: readonly [number, number][]): number {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let current: [number, number] | null = null;
  for (const [a, b] of sorted) {
    if (!current || a > current[1]) {
      if (current) total += current[1] - current[0];
      current = [a, b];
    } else current[1] = Math.max(current[1], b);
  }
  if (current) total += current[1] - current[0];
  return total;
}

function stats(ctx: OpContext): Static<typeof incidentOps.IncidentStats> {
  const now = Date.now();
  const from = new Date(now - 30 * day);
  const midnight = new Date(new Date().toISOString().slice(0, 10)).getTime();
  const rows = ctx.db.select().from(incidents).where(gte(incidents.startedAt, from)).all();
  const nodeRows = rows.length
    ? ctx.db
        .select()
        .from(incidentNodes)
        .where(
          inArray(
            incidentNodes.incidentId,
            rows.map((r) => r.id),
          ),
        )
        .all()
    : [];
  const byNode = new Map<string, { name: string; intervals: [number, number][] }>();
  const all: [number, number][] = [];
  for (const row of rows) {
    if (row.kind === "agent_down") continue;
    const members = nodeRows.filter((n) => n.incidentId === row.id);
    for (const n of members) {
      const start = members.length === 1 ? row.startedAt.getTime() : n.lastSeenAt.getTime();
      const end = (members.length === 1 ? row.endedAt : n.backAt)?.getTime() ?? row.endedAt?.getTime() ?? now;
      const name = ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, n.nodeId)).get()?.name ?? n.nodeName;
      const entry = byNode.get(n.nodeId) ?? { name, intervals: [] };
      entry.intervals.push([start, end]);
      byNode.set(n.nodeId, entry);
      all.push([start, end]);
    }
  }
  const causes = new Map<incidentOps.IncidentCause, number>();
  for (const row of rows) if (row.cause) causes.set(row.cause, (causes.get(row.cause) ?? 0) + 1);
  return {
    last30Days: rows.length,
    today: rows.filter((r) => r.startedAt.getTime() >= midnight).length,
    downtimeMs: unionMs(all),
    downtimeByNode: [...byNode.entries()]
      .map(([nodeId, v]) => ({ nodeId, name: v.name, ms: unionMs(v.intervals) }))
      .sort((a, b) => b.ms - a.ms),
    byCause: [...causes.entries()].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count),
    ongoing: ongoingCount(ctx.db),
  };
}

function watching(ctx: OpContext, settings: StoredIncidentSettings) {
  if (!settings.enabled) return [];
  return ctx.db
    .select({ id: nodes.id, name: nodes.name })
    .from(nodes)
    .orderBy(nodes.name)
    .all()
    .filter((n) => settings.nodeIds === null || settings.nodeIds.includes(n.id));
}

export const list = implement(incidentOps.list, (input, ctx) => {
  const limit = input.limit ?? 50;
  const filters = [];
  if (input.status === "ongoing") filters.push(eq(incidents.status, "ongoing"));
  if (input.status === "resolved") filters.push(ne(incidents.status, "ongoing"));
  if (input.cause) filters.push(eq(incidents.cause, input.cause));
  if (input.nodeId) {
    const ids = ctx.db
      .select({ id: incidentNodes.incidentId })
      .from(incidentNodes)
      .where(eq(incidentNodes.nodeId, input.nodeId))
      .all()
      .map((r) => r.id);
    filters.push(inArray(incidents.id, ids.length ? ids : [""]));
  }
  let rows = ctx.db
    .select()
    .from(incidents)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(incidents.startedAt), desc(incidents.id))
    .all();
  if (input.cursor) {
    const [ms, id] = input.cursor.split(":");
    const at = Number(ms);
    rows = rows.filter((r) => r.startedAt.getTime() < at || (r.startedAt.getTime() === at && r.id < (id ?? "")));
  }
  let summaries = rows.map((row) => summaryOf(ctx.db, row));
  const q = input.q?.trim().toLowerCase();
  if (q) {
    summaries = summaries.filter((s) =>
      [s.title, s.causeLabel ?? "", s.cause ?? "", ...s.nodes.map((n) => n.name)].some((text) => text.toLowerCase().includes(q)),
    );
  }
  const page = summaries.slice(0, limit);
  const last = page.at(-1);
  const settings = readIncidentSettings(ctx.db);
  return {
    incidents: page,
    nextCursor: summaries.length > limit && last ? `${new Date(last.startedAt).getTime()}:${last.id}` : null,
    stats: stats(ctx),
    enabled: settings.enabled,
    watching: watching(ctx, settings),
  };
});

export const get = implement(incidentOps.get, (input, ctx) => incidentView(ctx.db, getRow(ctx, input.incidentId)));

export const status = implement(incidentOps.status, (_input, ctx) => {
  const visible = ctx.access.can("nodes.view");
  return { enabled: readIncidentSettings(ctx.db).enabled, visible, ongoing: visible ? ongoingCount(ctx.db) : 0 };
});

export const reanalyze = implement(incidentOps.reanalyze, (input, ctx) => {
  const row = getRow(ctx, input.incidentId);
  if (row.status === "ongoing")
    throw new OpError("CONFLICT", "A node of this incident is still away. It is analyzed once every node is back.");
  if (row.analysis === "running") throw new OpError("CONFLICT", "The analysis is already running.");
  const offline = nodesOf(ctx.db, row.id).filter((n) => !ctx.agents.isOnline(n.nodeId));
  if (offline.length > 0) {
    throw new OpError(
      "CONFLICT",
      `${offline.map((n) => n.nodeName).join(", ")} ${offline.length === 1 ? "is" : "are"} offline, so its checks cannot be read.`,
    );
  }
  ctx.db.update(incidents).set({ status: "analyzing", analysis: "waiting", analysisError: null }).where(eq(incidents.id, row.id)).run();
  appendLog(ctx.db, row.id, { text: `${principalName(ctx)} asked for a new analysis`, tone: "info", nodeId: null });
  ctx.jobs.enqueue(analyzeJobType, { incidentId: row.id }, { dedupeKey: `incident-analyze:${row.id}` });
  publishIncidents(ctx);
  return {};
});

export const close = implement(incidentOps.close, (input, ctx) => {
  const row = getRow(ctx, input.incidentId);
  if (row.status !== "ongoing") throw new OpError("CONFLICT", "Only an ongoing incident can be closed.");
  ctx.db
    .update(incidents)
    .set({
      status: "resolved",
      endedAt: new Date(),
      analysis: "skipped",
      analysisError: `Closed by ${principalName(ctx)} before every node was back.`,
    })
    .where(eq(incidents.id, row.id))
    .run();
  appendLog(ctx.db, row.id, { text: `Closed by ${principalName(ctx)}`, tone: "info", nodeId: null });
  publishIncidents(ctx);
  return {};
});

function settingsView(ctx: OpContext): Static<typeof incidentOps.SettingsView> {
  const settings = readIncidentSettings(ctx.db);
  const ai = readAiSettings(ctx.db);
  return {
    ...settings,
    nodes: ctx.db
      .select({ id: nodes.id, name: nodes.name, isPanelNode: nodes.isPanelNode })
      .from(nodes)
      .orderBy(nodes.name)
      .all()
      .map((n) => {
        const caps = ctx.agents.capabilities(n.id);
        return {
          ...n,
          online: ctx.agents.isOnline(n.id),
          // Offline: unknown, so not flagged until it connects.
          agentSupported: caps === null || caps.has("node.incident-checks.v1"),
        };
      }),
    ai: {
      ready: ai.enabled && ai.keySealed !== null,
      monthlyBudgetUsd: ai.monthlyBudgetUsd,
      usedThisMonthUsd: Math.round(monthSpendUsd(ctx.db) * 100) / 100,
    },
  };
}

export const settings = implement(incidentOps.settings, (_input, ctx) => settingsView(ctx));

export const updateSettings = implement(incidentOps.updateSettings, (input, ctx) => {
  const current = readIncidentSettings(ctx.db);
  const known = new Set(
    ctx.db
      .select({ id: nodes.id })
      .from(nodes)
      .all()
      .map((n) => n.id),
  );
  if (input.nodeIds) {
    const unknown = input.nodeIds.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new OpError("BAD_REQUEST", "Some of those nodes do not exist.", { field: "nodeIds" });
  }
  if (input.confirmFromNodeId && !known.has(input.confirmFromNodeId)) {
    throw new OpError("BAD_REQUEST", "That node does not exist.", { field: "confirmFromNodeId" });
  }
  const next: StoredIncidentSettings = { ...current };
  for (const [key, value] of Object.entries(input) as [keyof StoredIncidentSettings, never][]) {
    if (value !== undefined) next[key] = value;
  }
  setSetting(ctx.db, "incidents", next);
  // The recorder follows NodeSettings.connectivity (index.ts contributor).
  const recorderChanged =
    next.enabled !== current.enabled ||
    next.recorderSamples !== current.recorderSamples ||
    next.recorderMinutes !== current.recorderMinutes ||
    JSON.stringify(next.nodeIds) !== JSON.stringify(current.nodeIds);
  if (recorderChanged) ctx.agents.desired.markDirty({ all: true });
  ctx.live.publish("panel", { type: "invalidate", ops: ["incidents.settings", "incidents.status", "incidents.list"] });
  return settingsView(ctx);
});
