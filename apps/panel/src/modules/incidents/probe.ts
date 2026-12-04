// The first look at nodes that went away: what the panel and the other
// nodes see from outside while they are down. Three sources, each
// optional: the panel's own TCP connects to the node, other nodes' agents
// probing it (ProbeHost: ping, the neighbor entry when they share a subnet,
// TCP connects), and RIPEstat's routing status for its address (how many of
// RIPE's BGP collectors still see a route to it). The verdict line is
// worked out here by rules, without the AI: nothing is spent while a node
// is down.

import { isIP, Socket } from "node:net";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { eq } from "drizzle-orm";
import { type IncidentFirstLook, nodes } from "../../db/schema";
import type { Deps } from "../../deps";
import { privateIpv4Of } from "../domains/lookup";
import { blockedReason } from "../uptime/targets";
import type { StoredIncidentSettings } from "./settings";

type NodeRow = typeof nodes.$inferSelect;

/** Ports a Linux server usually answers on: SSH, and the node's edge. */
export const probePorts = [22, 443] as const;
const connectTimeoutMs = 3000;
const peerTimeoutMs = 20_000;
const routingTimeoutMs = 10_000;
/** Other nodes asked per away node. */
const maxPeers = 3;

/** The first IP literal the node is known by: its owner-set address when it is one, its public addresses, its private one. */
export function probeAddress(row: Pick<NodeRow, "publicAddress" | "publicIpv4" | "publicIpv6" | "facts">): string | null {
  for (const candidate of [row.publicAddress, row.publicIpv4, row.publicIpv6, privateIpv4Of(row.facts)]) {
    const address = candidate?.trim().replace(/^\[(.*)\]$/, "$1") ?? "";
    if (isIP(address)) return address;
  }
  return null;
}

/** The /24 (IPv4) or /48 (IPv6) of an address, to prefer other nodes on the same network. */
export function networkOf(address: string): string | null {
  if (isIP(address) === 4) return address.split(".").slice(0, 3).join(".");
  if (isIP(address) === 6) return address.toLowerCase().split(":").slice(0, 3).join(":");
  return null;
}

export type ConnectResult = { result: "open" | "refused" | "timeout" | "error"; ms: number | null };

export type Connect = (address: string, port: number) => Promise<ConnectResult>;

const tcpConnect: Connect = (address, port) =>
  new Promise((resolve) => {
    const started = performance.now();
    const socket = new Socket();
    let done = false;
    const finish = (result: ConnectResult["result"]) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ result, ms: result === "open" || result === "refused" ? Math.round(performance.now() - started) : null });
    };
    socket.setTimeout(connectTimeoutMs, () => finish("timeout"));
    socket.once("connect", () => finish("open"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED" ? "refused" : "error"));
    socket.connect(port, address);
  });

let connect: Connect = tcpConnect;

export type RoutingFetch = (url: string, init: RequestInit) => Promise<Response>;
let routingFetch: RoutingFetch = (url, init) => fetch(url, init);

/** Tests answer the panel's connects and RIPEstat themselves; null goes back to the network. */
export function setProbeTransport(next: { connect?: Connect | null; fetch?: RoutingFetch | null }): void {
  if (next.connect !== undefined) connect = next.connect ?? tcpConnect;
  if (next.fetch !== undefined) routingFetch = next.fetch ?? ((url, init) => fetch(url, init));
}

type Routing = NonNullable<IncidentFirstLook["routing"]>;

/**
 * RIPEstat routing-status for a public address: the covering prefix, its
 * origin ASes and how many RIS peers see it. Null for private addresses,
 * and when RIPEstat does not answer in time or answers something else.
 */
export async function routingStatus(nodeId: string, address: string): Promise<Routing | null> {
  if (blockedReason(address) !== null) return null;
  try {
    const url = `https://stat.ripe.net/data/routing-status/data.json?resource=${encodeURIComponent(address)}&sourceapp=seylo-incidents`;
    const res = await routingFetch(url, { signal: AbortSignal.timeout(routingTimeoutMs), headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Record<string, unknown> };
    return parseRoutingStatus(nodeId, address, body.data);
  } catch {
    return null;
  }
}

export function parseRoutingStatus(nodeId: string, address: string, data: Record<string, unknown> | undefined): Routing | null {
  if (!data) return null;
  const family = isIP(address) === 6 ? "v6" : "v4";
  const visibility = (data.visibility as Record<string, { ris_peers_seeing?: unknown; total_ris_peers?: unknown }> | undefined)?.[family];
  const seenBy = Number(visibility?.ris_peers_seeing);
  const totalPeers = Number(visibility?.total_ris_peers);
  if (!Number.isFinite(seenBy) || !Number.isFinite(totalPeers) || totalPeers <= 0) return null;
  const lastSeen = data.last_seen as { prefix?: unknown } | undefined;
  const resource = typeof data.resource === "string" && data.resource.includes("/") ? data.resource : null;
  const prefix = resource ?? (typeof lastSeen?.prefix === "string" ? lastSeen.prefix : address);
  const originAsns = (Array.isArray(data.origins) ? data.origins : [])
    .map((origin) => Number((origin as { origin?: unknown }).origin))
    .filter((asn) => Number.isInteger(asn) && asn > 0);
  return { nodeId, address, prefix, originAsns: [...new Set(originAsns)], seenBy, totalPeers };
}

export interface AwayNode {
  nodeId: string;
  name: string;
  address: string | null;
}

/** Other online nodes to ask about `target`, best first: the chosen confirmer, then the ones on its network. */
export function pickPeers(
  deps: Pick<Deps, "db" | "agents">,
  settings: StoredIncidentSettings,
  target: AwayNode,
  away: ReadonlySet<string>,
) {
  const candidates = deps.db
    .select()
    .from(nodes)
    .all()
    .filter((row) => !away.has(row.id) && row.id !== target.nodeId && deps.agents.supports(row.id, "probeHost"));
  const net = target.address ? networkOf(target.address) : null;
  const rank = (row: NodeRow) => {
    if (row.id === settings.confirmFromNodeId) return 0;
    const own = probeAddress(row);
    return net && own && networkOf(own) === net ? 1 : 2;
  };
  return candidates.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, maxPeers);
}

/** Looks at the away nodes from the panel, from other nodes and in public routing. Never throws. */
export async function firstLook(
  deps: Pick<Deps, "db" | "agents" | "logger">,
  settings: StoredIncidentSettings,
  away: readonly AwayNode[],
): Promise<IncidentFirstLook> {
  const awayIds = new Set(away.map((n) => n.nodeId));
  const look: IncidentFirstLook = { at: new Date().toISOString(), verdict: "", panel: [], peers: [], routing: null };
  const tasks: Promise<void>[] = [];
  for (const target of away) {
    const address = target.address;
    if (!address) continue;
    for (const port of probePorts) {
      tasks.push(
        connect(address, port).then((r) => {
          look.panel.push({ nodeId: target.nodeId, address, port, result: r.result, ms: r.ms });
        }),
      );
    }
    if (settings.askOtherNodes) {
      for (const peer of pickPeers(deps, settings, target, awayIds)) {
        tasks.push(
          deps.agents
            .call(peer.id, "probeHost", { address, pingCount: 3, tcpPorts: [...probePorts] }, { timeoutMs: peerTimeoutMs })
            .then((res) => {
              look.peers.push({
                fromNodeId: peer.id,
                fromNodeName: peer.name,
                targetNodeId: target.nodeId,
                address,
                sameSubnet: res.sameSubnet,
                pingSent: res.pingSent,
                pingReceived: res.pingReceived,
                rttMs: res.pingRtt ? Math.round((Number(res.pingRtt.seconds) * 1000 + res.pingRtt.nanos / 1e6) * 10) / 10 : null,
                neighborState: res.neighborState,
                tcp: res.tcp.map((t) => ({ port: t.port, result: t.result })),
                error: res.pingError || null,
              });
            })
            .catch((error: unknown) => {
              look.peers.push({
                fromNodeId: peer.id,
                fromNodeName: peer.name,
                targetNodeId: target.nodeId,
                address,
                sameSubnet: false,
                pingSent: 0,
                pingReceived: 0,
                rttMs: null,
                neighborState: "",
                tcp: [],
                error: error instanceof Error ? error.message.slice(0, 200) : "The probe failed.",
              });
            }),
        );
      }
    }
    if (settings.publicRouting && !look.routing) {
      tasks.push(
        routingStatus(target.nodeId, address).then((routing) => {
          if (routing && !look.routing) look.routing = routing;
        }),
      );
    }
  }
  await Promise.all(tasks.map((task) => task.catch((error) => deps.logger.warn({ err: error }, "an incident probe failed"))));
  look.panel.sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.port - b.port);
  look.peers.sort((a, b) => a.targetNodeId.localeCompare(b.targetNodeId) || a.fromNodeName.localeCompare(b.fromNodeName));
  look.verdict = lookVerdict(look, away);
  return look;
}

/** Whether only the agent is away: the panel itself reaches one of the machine's ports (open or refused). */
export function onlyAgentAway(look: IncidentFirstLook, nodeId: string): boolean {
  return look.panel.some((p) => p.nodeId === nodeId && (p.result === "open" || p.result === "refused"));
}

/** Anycast addresses the panel connects to, to tell whether its own network works. */
const internetAnchors: readonly [string, number][] = [
  ["1.1.1.1", 443],
  ["8.8.8.8", 443],
  ["9.9.9.9", 443],
];

/**
 * Whether the panel's own network works, so a node it lost is really away
 * and not cut off from a panel that is itself offline: another node's agent
 * is still connected (not the panel's node, whose agent connects locally),
 * or the panel reaches the internet.
 */
export async function panelReachesOut(deps: Pick<Deps, "db" | "agents">, nodeId: string): Promise<boolean> {
  const others = deps.db
    .select({ id: nodes.id, isPanelNode: nodes.isPanelNode })
    .from(nodes)
    .all()
    .filter((n) => n.id !== nodeId && !n.isPanelNode);
  if (others.some((n) => deps.agents.isOnline(n.id))) return true;
  const results = await Promise.all(internetAnchors.map(([address, port]) => connect(address, port)));
  return results.some((r) => r.result === "open" || r.result === "refused");
}

/** Whether anything reached the machine: a ping answer, or a TCP port that answered (open or refused). */
export function machineAnswers(look: IncidentFirstLook, nodeId: string): boolean {
  const tcpAnswered = (result: string) => result === "open" || result === "refused";
  return (
    look.panel.some((p) => p.nodeId === nodeId && tcpAnswered(p.result)) ||
    look.peers.some((p) => p.targetNodeId === nodeId && (p.pingReceived > 0 || p.tcp.some((t) => tcpAnswered(t.result))))
  );
}

/** One line on what the checks from outside say. */
export function lookVerdict(look: IncidentFirstLook, away: readonly AwayNode[]): string {
  const who = away.length === 1 ? (away[0]?.name ?? "The node") : "The nodes";
  const routing = look.routing;
  if (routing && routing.seenBy / routing.totalPeers < 0.5) {
    return `Most of the internet lost the route to ${routing.prefix} (${routing.seenBy} of ${routing.totalPeers} BGP peers still see it): a routing problem at the provider.`;
  }
  const answering = away.filter((n) => machineAnswers(look, n.nodeId));
  if (answering.length > 0 && answering.length === away.length) {
    const panelReached = look.panel.some((p) => p.result === "open" || p.result === "refused");
    return panelReached
      ? `${who} still answers from outside; only the agent is away.`
      : `${who} answers from ${look.peers.find((p) => p.pingReceived > 0)?.fromNodeName ?? "another node"} but not from the panel: a network problem between them.`;
  }
  const sameNet = look.peers.filter((p) => p.sameSubnet && !p.error);
  if (sameNet.length > 0) {
    const noArp = sameNet.every((p) => p.neighborState === "FAILED" || p.neighborState === "INCOMPLETE" || p.neighborState === "");
    if (noArp) {
      return `${who} does not answer even on its own network (no ARP answer to ${sameNet[0]?.fromNodeName}): it is off, hung, or its link is down.`;
    }
    return `${who} is seen on its own network but does not answer: the machine may be hung or firewalled.`;
  }
  if (routing) {
    return `Its routes look normal (${routing.seenBy} of ${routing.totalPeers} BGP peers see ${routing.prefix}) but nothing answers: the machine, its link or the provider's port.`;
  }
  const asked = new Set(look.peers.filter((p) => !p.error).map((p) => p.fromNodeName)).size;
  return asked > 0
    ? `Nothing answers from the panel or ${asked === 1 ? "another node" : `${asked} other nodes`}.`
    : "Nothing answers from the panel.";
}

/** The away nodes' rows as AwayNode. */
export function awayNodes(deps: Pick<Deps, "db">, nodeIds: readonly string[]): AwayNode[] {
  return nodeIds.flatMap((nodeId) => {
    const row = deps.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
    return row ? [{ nodeId, name: row.name, address: probeAddress(row) }] : [];
  });
}

/** ms of a protobuf Timestamp, or null. */
export function tsMs(value: Parameters<typeof timestampMs>[0] | undefined): number | null {
  return value ? timestampMs(value) : null;
}
