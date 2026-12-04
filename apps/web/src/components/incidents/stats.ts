// The Incidents list's three stat cards (Main.dc.html): incidents in the
// last 30 days, downtime with the nodes behind it, and where the analyzed
// ones came from, grouped the way a person reads them: the provider's
// network (its ports and its routing), power, the servers themselves (the
// machine or the agent) and the rest (planned work, unknown).

import type { incidents, OpOutput } from "@seylo/ops";
import { t } from "../../i18n/t";
import { formatSpan } from "./format";

export type Stats = OpOutput<typeof incidents.list>["stats"];

export type CauseGroup = "network" | "power" | "servers" | "other";

const groupOf: Record<incidents.IncidentCause, CauseGroup> = {
  provider_network: "network",
  provider_routing: "network",
  power: "power",
  server: "servers",
  agent: "servers",
  planned: "other",
  unknown: "other",
};

/** Bar colors, in the order the segments are drawn. */
export const groupColors: Record<CauseGroup, string> = {
  network: "bg-chip-sky-fg",
  power: "bg-status-busy",
  servers: "bg-status-error",
  other: "bg-status-off",
};

export interface CauseSummary {
  total: number;
  /** The provider's side: its network and the power. */
  provider: number;
  groups: Record<CauseGroup, number>;
}

export function causeSummary(byCause: Stats["byCause"]): CauseSummary {
  const groups: Record<CauseGroup, number> = { network: 0, power: 0, servers: 0, other: 0 };
  for (const { cause, count } of byCause) groups[groupOf[cause]] += count;
  const total = groups.network + groups.power + groups.servers + groups.other;
  return { total, provider: groups.network + groups.power, groups };
}

/** "2 network · 2 power · 0 on the servers", with "· 1 other" only when there are others. */
export function causeLine(summary: CauseSummary): string {
  const parts = [
    t("incidents.stats.network", { count: summary.groups.network }),
    t("incidents.stats.power", { count: summary.groups.power }),
    t("incidents.stats.servers", { count: summary.groups.servers }),
  ];
  if (summary.groups.other > 0) parts.push(t("incidents.stats.other", { count: summary.groups.other }));
  return parts.join(t("format.separator"));
}

/** "il-tlv 19h 0m · il-ra 5h 11m": the nodes that were away longest, at most three. */
export function downtimeLine(byNode: Stats["downtimeByNode"]): string {
  return [...byNode]
    .filter((node) => node.ms > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 3)
    .map((node) => `${node.name} ${formatSpan(node.ms)}`)
    .join(t("format.separator"));
}
