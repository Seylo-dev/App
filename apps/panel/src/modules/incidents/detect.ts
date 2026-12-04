// Noticing incidents. Event driven, no timers on the AI:
//
// - The panel loses a watched node's agent: after openAfterSeconds (60 s by
//   default) a detect job looks from outside (probe.ts). Unless the panel
//   itself is cut off (no other node's agent connected and no answer from
//   the internet: then it tries again every minute), an incident opens:
//   "agent_down" when the panel reaches one of the machine's ports (and
//   that kind is on), else "offline". A node that goes away within 5 minutes
//   of another's ongoing offline incident joins it (one provider outage,
//   one incident). The first look is repeated every 15 minutes while a node
//   is away, with a still-down reminder when that is on.
// - The node comes back: it is marked back (rebooted when NodeFacts.boot_time
//   moved); once every node of the incident is back the analysis job runs
//   (analyze.ts), 45 s later so the agent's outbox and recorder settle.
// - A node comes back with a new boot time and no incident open for it (a
//   reboot shorter than the grace, or one while the panel was down): a
//   "reboot" incident, analyzed right away, when onReboot is on.
// Reboots, Docker and panel updates a person started from the panel (the
// audit log, the last 15 minutes) open nothing.

import { timestampMs } from "@bufbuild/protobuf/wkt";
import { and, eq, gte, inArray } from "drizzle-orm";
import type { PanelDb } from "../../db/client";
import { auditLog, incidentNodes, incidents, nodes } from "../../db/schema";
import type { Deps } from "../../deps";
import { defineJob } from "../../jobs/queue";
import { awayNodes, firstLook, onlyAgentAway, panelReachesOut } from "./probe";
import { nodeMemory, readIncidentSettings, rememberNode, watches } from "./settings";
import {
  appendFirstLook,
  appendLog,
  groupCandidate,
  incidentRow,
  nodeNames,
  nodesOf,
  ongoingFor,
  provisionalTitle,
  publishIncidents,
} from "./store";

export const detectJobType = "incidents.detect";
export const recheckJobType = "incidents.recheck";
export const analyzeJobType = "incidents.analyze";

export const recheckEveryMs = 15 * 60_000;
/** Wait after the last node is back before reading its checks. */
export const analyzeDelayMs = 45_000;
/** A boot time that moved more than this is a reboot (it is worked out from the uptime, so it jitters). */
const bootJitterMs = 120_000;
const plannedWindowMs = 15 * 60_000;
/** While the panel itself has no network, detection is tried again every minute, for up to a day. */
const cutOffRetryMs = 60_000;
const maxCutOffTries = 24 * 60;

/** Ops a person runs that take a node away on purpose. */
const plannedOps = ["nodes.reboot", "nodes.updateDocker", "updates.updateNode", "updates.updatePanel"];

/** The op of a planned reboot or update of the node since `sinceMs`, or null. */
export function plannedAction(db: PanelDb, nodeId: string, sinceMs: number): string | null {
  const rows = db
    .select({ opId: auditLog.opId, input: auditLog.input })
    .from(auditLog)
    .where(and(inArray(auditLog.opId, plannedOps), gte(auditLog.at, new Date(sinceMs)), eq(auditLog.outcome, "ok")))
    .all();
  const isPanelNode = db.select({ is: nodes.isPanelNode }).from(nodes).where(eq(nodes.id, nodeId)).get()?.is ?? false;
  for (const row of rows) {
    const input = row.input as { nodeId?: unknown } | null;
    if (input?.nodeId === nodeId) return row.opId;
    if (row.opId === "updates.updatePanel" && isPanelNode) return row.opId;
  }
  return null;
}

function analyzeLater(deps: Pick<Deps, "jobs">, incidentId: string, delayMs = analyzeDelayMs): void {
  deps.jobs.enqueue(analyzeJobType, { incidentId }, { runAt: new Date(Date.now() + delayMs), dedupeKey: `incident-analyze:${incidentId}` });
}

function recheckLater(deps: Pick<Deps, "jobs">, incidentId: string, round: number): void {
  deps.jobs.enqueue(
    recheckJobType,
    { incidentId },
    { runAt: new Date(Date.now() + recheckEveryMs), dedupeKey: `incident-recheck:${incidentId}:${round}` },
  );
}

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** onConnection: the panel lost (false) or got back (true) a node's agent. Never throws. */
export function onConnectionChange(deps: Deps, nodeId: string, online: boolean): void {
  try {
    if (online) nodeBack(deps, nodeId);
    else nodeAway(deps, nodeId);
  } catch (error) {
    deps.logger.error({ err: error, nodeId }, "incidents: handling a node connection change failed");
  }
}

function nodeAway(deps: Deps, nodeId: string): void {
  const now = Date.now();
  rememberNode(deps.db, nodeId, { awaySince: now });
  const settings = readIncidentSettings(deps.db);
  if (!watches(settings, nodeId)) return;
  deps.jobs.enqueue(
    detectJobType,
    { nodeId, since: String(now) },
    { runAt: new Date(now + settings.openAfterSeconds * 1000), dedupeKey: `incident-detect:${nodeId}` },
  );
}

function nodeBack(deps: Deps, nodeId: string): void {
  const now = new Date();
  const facts = deps.agents.state.get(nodeId)?.facts ?? null;
  const bootMs = facts?.bootTime ? timestampMs(facts.bootTime) : null;
  const memory = nodeMemory(deps.db, nodeId);
  const rebooted = bootMs !== null && memory.bootTime !== undefined && Math.abs(bootMs - memory.bootTime) > bootJitterMs;
  rememberNode(deps.db, nodeId, { bootTime: bootMs ?? memory.bootTime, awaySince: undefined });
  const name = deps.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get()?.name ?? "A node";

  const ongoing = ongoingFor(deps.db, nodeId);
  if (ongoing) {
    const { incident } = ongoing;
    deps.db
      .update(incidentNodes)
      .set({ backAt: now, rebooted })
      .where(and(eq(incidentNodes.incidentId, incident.id), eq(incidentNodes.nodeId, nodeId)))
      .run();
    if (rebooted && bootMs !== null)
      appendLog(deps.db, incident.id, { at: new Date(bootMs), text: `${name} booted`, tone: "info", nodeId });
    appendLog(deps.db, incident.id, { text: `${name} is back`, tone: "good", nodeId });
    if (nodesOf(deps.db, incident.id).every((n) => n.backAt !== null)) {
      deps.db.update(incidents).set({ status: "analyzing", endedAt: now, analysis: "waiting" }).where(eq(incidents.id, incident.id)).run();
      analyzeLater(deps, incident.id);
    }
    publishIncidents(deps);
    return;
  }

  const settings = readIncidentSettings(deps.db);
  if (!rebooted || bootMs === null || !watches(settings, nodeId) || !settings.onReboot) return;
  const startedAt = Math.min(memory.awaySince ?? bootMs, bootMs);
  const planned = plannedAction(deps.db, nodeId, startedAt - plannedWindowMs);
  if (planned) {
    deps.logger.info({ nodeId, op: planned }, "incidents: a planned reboot or update, no incident");
    return;
  }
  const id = deps.db.transaction((tx) => {
    const row = tx
      .insert(incidents)
      .values({
        status: "analyzing",
        kind: "reboot",
        title: provisionalTitle("reboot", [name]),
        startedAt: new Date(startedAt),
        detectedAt: now,
        endedAt: now,
        analysis: "waiting",
      })
      .returning({ id: incidents.id })
      .get();
    const node = tx.select().from(nodes).where(eq(nodes.id, nodeId)).get();
    tx.insert(incidentNodes)
      .values({
        incidentId: row.id,
        nodeId,
        nodeName: name,
        lastSeenAt: new Date(startedAt),
        backAt: now,
        rebooted: true,
        address: node?.publicAddress ?? node?.publicIpv4 ?? null,
      })
      .run();
    return row.id;
  });
  if (memory.awaySince !== undefined)
    appendLog(deps.db, id, { at: new Date(memory.awaySince), text: `${name}'s agent disconnected`, tone: "bad", nodeId });
  appendLog(deps.db, id, { at: new Date(bootMs), text: `${name} booted at ${clock(bootMs)} UTC`, tone: "info", nodeId });
  appendLog(deps.db, id, { text: `${name} reconnected with a new boot time`, tone: "good", nodeId });
  publishIncidents(deps);
  analyzeLater(deps, id);
}

export const detectJob = defineJob<{ nodeId: string; since: string; tries?: number }>({
  type: detectJobType,
  maxAttempts: 2,
  async run(payload, ctx) {
    const { nodeId } = payload;
    const since = Number(payload.since) || Date.now();
    const settings = readIncidentSettings(ctx.db);
    if (!watches(settings, nodeId) || ctx.agents.isOnline(nodeId) || ongoingFor(ctx.db, nodeId)) return;
    const row = ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
    if (!row || row.disabledAt) return;
    const planned = plannedAction(ctx.db, nodeId, since - plannedWindowMs);
    if (planned) {
      ctx.logger.info({ nodeId, op: planned }, "incidents: a planned reboot or update, no incident");
      return;
    }

    // Every agent drops when the panel's own network does: no incident for that.
    const tries = payload.tries ?? 0;
    if (!(await panelReachesOut(ctx, nodeId))) {
      ctx.logger.warn(
        { nodeId, tries },
        "incidents: the panel itself has no network, so a lost node proves nothing; trying again in a minute",
      );
      if (tries < maxCutOffTries) {
        ctx.jobs.enqueue(
          detectJobType,
          { nodeId, since: payload.since, tries: tries + 1 },
          { runAt: new Date(Date.now() + cutOffRetryMs), dedupeKey: `incident-detect:${nodeId}:cut-off:${tries + 1}` },
        );
      }
      return;
    }

    const away = awayNodes(ctx, [nodeId]);
    const look = await firstLook(ctx, settings, away);
    // Only when the panel itself reaches the machine is it the agent; when
    // just other nodes do, it is the network between the panel and the node.
    const kind = onlyAgentAway(look, nodeId) ? "agent_down" : "offline";
    if (kind === "agent_down" && !settings.onAgentDown) return;
    // The probes took seconds: the node may be back, or another job may have opened one.
    if (ctx.agents.isOnline(nodeId) || ongoingFor(ctx.db, nodeId)) return;

    const now = new Date();
    const group = kind === "offline" ? groupCandidate(ctx.db, since) : undefined;
    const joinable = group?.kind === "offline" ? group : undefined;
    const incidentId = ctx.db.transaction((tx) => {
      const id =
        joinable?.id ??
        tx
          .insert(incidents)
          .values({ status: "ongoing", kind, title: provisionalTitle(kind, [row.name]), startedAt: new Date(since), detectedAt: now })
          .returning({ id: incidents.id })
          .get().id;
      tx.insert(incidentNodes)
        .values({ incidentId: id, nodeId, nodeName: row.name, lastSeenAt: new Date(since), address: away[0]?.address ?? null })
        .onConflictDoNothing()
        .run();
      if (joinable) {
        const names = tx
          .select({ name: incidentNodes.nodeName })
          .from(incidentNodes)
          .where(eq(incidentNodes.incidentId, id))
          .orderBy(incidentNodes.lastSeenAt)
          .all()
          .map((n) => n.name);
        const start = Math.min(joinable.startedAt.getTime(), since);
        tx.update(incidents)
          .set({ title: provisionalTitle(kind, names), startedAt: new Date(start) })
          .where(eq(incidents.id, id))
          .run();
      }
      return id;
    });
    appendLog(ctx.db, incidentId, { at: new Date(since), text: `${row.name}'s agent disconnected`, tone: "bad", nodeId });
    if (tries > 0) {
      appendLog(ctx.db, incidentId, {
        text: `Opened late: the panel itself had no network until ${clock(now.getTime())} UTC`,
        tone: "info",
        nodeId: null,
      });
    }
    appendLog(ctx.db, incidentId, {
      text: `${row.name} still away after ${settings.openAfterSeconds} s. ${look.verdict}`,
      tone: kind === "agent_down" ? "info" : "bad",
      nodeId,
    });
    appendFirstLook(ctx.db, incidentId, look);
    publishIncidents(ctx);

    const incident = incidentRow(ctx.db, incidentId);
    if (settings.notifyOpened && incident) {
      ctx.alerts.raise({
        event: "incident_opened",
        key: `incident:${incidentId}:opened:${nodeId}`,
        title: incident.title,
        message: look.verdict,
        nodeId,
        link: `/incidents/${incidentId}`,
      });
    }
    if (!joinable) recheckLater(ctx, incidentId, 1);
  },
});

/** "45m", "2h 15m". */
export function shortDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

export const recheckJob = defineJob<{ incidentId: string }>({
  type: recheckJobType,
  maxAttempts: 2,
  async run(payload, ctx) {
    const row = incidentRow(ctx.db, payload.incidentId);
    if (row?.status !== "ongoing") return;
    const awayRows = nodesOf(ctx.db, row.id).filter((n) => n.backAt === null);
    const away = awayNodes(
      ctx,
      awayRows.map((n) => n.nodeId),
    );
    const round = row.firstLooks.length;
    if (away.length === 0) {
      // Every away node was removed from the panel: nothing is left to wait for.
      ctx.db.update(incidents).set({ status: "resolved", endedAt: new Date(), analysis: "skipped" }).where(eq(incidents.id, row.id)).run();
      appendLog(ctx.db, row.id, { text: "Closed: the nodes were removed from the panel", tone: "info", nodeId: null });
      publishIncidents(ctx);
      return;
    }
    const settings = readIncidentSettings(ctx.db);
    const look = await firstLook(ctx, settings, away);
    const fresh = incidentRow(ctx.db, row.id);
    if (fresh?.status !== "ongoing") return;
    appendFirstLook(ctx.db, row.id, look);
    if (settings.notifyStillDown) {
      const reminders = fresh.reminders + 1;
      ctx.db.update(incidents).set({ reminders }).where(eq(incidents.id, row.id)).run();
      ctx.alerts.raise({
        event: "incident_still_down",
        key: `incident:${row.id}:still:${reminders}`,
        title: `${nodeNames(away.map((n) => n.name))} still away after ${shortDuration(Date.now() - fresh.startedAt.getTime())}`,
        message: look.verdict,
        nodeId: away[0]?.nodeId ?? null,
        link: `/incidents/${row.id}`,
      });
    }
    publishIncidents(ctx);
    recheckLater(ctx, row.id, round + 1);
  },
});

/**
 * At panel start: agents reconnect within seconds, so two minutes later a
 * watched node that is still away gets its detect job (one that went away
 * while the panel was down included), ongoing incidents get their next
 * recheck, and analyses a restart cut off run again.
 */
export function resumeAfterStart(deps: Deps): void {
  const settings = readIncidentSettings(deps.db);
  const startedAt = Date.now();
  const later = new Date(startedAt + 120_000);
  if (settings.enabled) {
    for (const row of deps.db.select({ id: nodes.id, disabledAt: nodes.disabledAt }).from(nodes).all()) {
      if (row.disabledAt || !watches(settings, row.id)) continue;
      const since = nodeMemory(deps.db, row.id).awaySince ?? startedAt;
      deps.jobs.enqueue(detectJobType, { nodeId: row.id, since: String(since) }, { runAt: later, dedupeKey: `incident-detect:${row.id}` });
    }
  }
  for (const row of deps.db.select().from(incidents).where(eq(incidents.status, "ongoing")).all()) {
    recheckLater(deps, row.id, row.firstLooks.length);
  }
  for (const row of deps.db
    .select({ id: incidents.id })
    .from(incidents)
    .where(and(eq(incidents.status, "analyzing"), inArray(incidents.analysis, ["waiting", "running"])))
    .all()) {
    analyzeLater(deps, row.id, 60_000);
  }
}

export { analyzeLater };
