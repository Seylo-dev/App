// "Checks from outside" on an ongoing incident (Ongoing.dc.html): the
// latest first look as one card per vantage point. The panel's own
// connects to each node, each other node's probe (ping, the neighbor entry
// on a shared subnet, TCP connects) and the public routing of the node's
// address. A card is red when nothing answered, green when everything did,
// amber in between, and plain when it could not tell.

import type { incidents } from "@seylo/ops";
import { t } from "../../i18n/t";

type FirstLook = incidents.FirstLook;

export type CheckTone = "bad" | "warn" | "good" | "neutral";

export interface OutsideCard {
  key: string;
  title: string;
  text: string;
  /** A quiet second line: the address checked, or who announces the route. */
  detail: string | null;
  /** The detail is an address. */
  mono: boolean;
  tone: CheckTone;
}

const resultWords = ["open", "refused", "timeout", "error"] as const;
type Result = (typeof resultWords)[number];

function resultWord(result: string): string {
  return (resultWords as readonly string[]).includes(result) ? t(`incidents.ongoing.results.${result as Result}`) : result;
}

/** "22, 443 timed out · 80 open": ports grouped by what they answered, in the order they came. */
export function portLine(ports: readonly { port: number; result: string }[]): string {
  const groups = new Map<string, number[]>();
  for (const { port, result } of ports) groups.set(result, [...(groups.get(result) ?? []), port]);
  return [...groups].map(([result, list]) => `${list.join(", ")} ${resultWord(result)}`).join(t("format.separator"));
}

function portTone(ports: readonly { result: string }[]): CheckTone {
  if (ports.length === 0) return "neutral";
  const open = ports.filter((p) => p.result === "open").length;
  if (open === ports.length) return "good";
  // Refused means the machine answered: it is up, the port is closed.
  if (open === 0 && !ports.some((p) => p.result === "refused")) return "bad";
  return "warn";
}

export function outsideCards(look: FirstLook | undefined, nodes: readonly { id: string; name: string }[]): OutsideCard[] {
  if (!look) return [];
  const several = nodes.length > 1;
  const nameOf = (id: string) => nodes.find((node) => node.id === id)?.name ?? id;
  const cards: OutsideCard[] = [];

  const byNode = new Map<string, FirstLook["panel"]>();
  for (const entry of look.panel) byNode.set(entry.nodeId, [...(byNode.get(entry.nodeId) ?? []), entry]);
  for (const [nodeId, entries] of byNode) {
    const open = entries.filter((e) => e.result === "open" && e.ms !== null);
    const fastest = open.length > 0 ? Math.min(...open.map((e) => e.ms as number)) : null;
    const line = portLine(entries);
    cards.push({
      key: `panel:${nodeId}`,
      title: several ? t("incidents.ongoing.fromPanelTo", { node: nameOf(nodeId) }) : t("incidents.ongoing.fromPanel"),
      text: fastest === null ? line : `${line}${t("format.separator")}${t("incidents.ongoing.rtt", { ms: fastest })}`,
      detail: [...new Set(entries.map((e) => e.address))].join(", "),
      mono: true,
      tone: portTone(entries),
    });
  }

  for (const peer of look.peers) {
    const parts: string[] = [];
    if (peer.error) parts.push(peer.error);
    else {
      parts.push(t("incidents.ongoing.pings", { received: peer.pingReceived, sent: peer.pingSent }));
      if (peer.rttMs !== null && peer.pingReceived > 0) parts.push(t("incidents.ongoing.rtt", { ms: Math.round(peer.rttMs * 10) / 10 }));
      if (peer.sameSubnet && peer.neighborState) parts.push(t("incidents.ongoing.neighbor", { state: peer.neighborState }));
      if (peer.tcp.length > 0) parts.push(portLine(peer.tcp));
    }
    const answered = peer.pingReceived > 0 || peer.tcp.some((p) => p.result === "open" || p.result === "refused");
    const all = peer.pingSent > 0 && peer.pingReceived === peer.pingSent && peer.tcp.every((p) => p.result === "open");
    const detail = peer.sameSubnet ? `${peer.address}${t("format.separator")}${t("incidents.ongoing.sameNetwork")}` : peer.address;
    cards.push({
      key: `peer:${peer.fromNodeId}:${peer.targetNodeId}`,
      title: several
        ? t("incidents.ongoing.fromNodeTo", { node: peer.fromNodeName, target: nameOf(peer.targetNodeId) })
        : t("incidents.ongoing.fromNode", { node: peer.fromNodeName }),
      text: parts.join(t("format.separator")),
      detail,
      mono: true,
      tone: peer.error ? "neutral" : all ? "good" : answered ? "warn" : "bad",
    });
  }

  const routing = look.routing;
  if (routing) {
    const share = routing.totalPeers > 0 ? routing.seenBy / routing.totalPeers : null;
    cards.push({
      key: "routing",
      title: t("incidents.ongoing.routing"),
      text: t("incidents.ongoing.routingText", { seen: routing.seenBy, total: routing.totalPeers, prefix: routing.prefix }),
      detail:
        routing.originAsns.length > 0
          ? t("incidents.ongoing.origin", { asns: routing.originAsns.map((asn) => `AS${asn}`).join(", ") })
          : null,
      mono: false,
      tone: share === null ? "neutral" : share >= 0.9 ? "good" : share >= 0.5 ? "warn" : "bad",
    });
  }
  return cards;
}
