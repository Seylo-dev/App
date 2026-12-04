// Settings keys of the incidents module: what an owner set in Settings >
// Incidents, and what the panel remembers about each node between its
// connections (the boot time it reported last, when it last went away), so
// a reboot or an outage that spans a panel restart is still noticed.

import type { incidents as incidentOps } from "@seylo/ops";
import type { PanelDb } from "../../db/client";
import { getSetting, setSetting } from "../../settings";

export type StoredIncidentSettings = incidentOps.IncidentSettings;

export interface NodeMemory {
  /** NodeFacts.boot_time at the node's last connect, ms. */
  bootTime?: number;
  /** When the panel last lost the node's agent, ms; cleared when it is back. */
  awaySince?: number;
}

declare module "../../settings" {
  interface SettingValues {
    incidents: StoredIncidentSettings;
    /** By node id. */
    incidentNodeMemory: Record<string, NodeMemory>;
  }
}

export const defaultIncidentSettings: StoredIncidentSettings = {
  enabled: false,
  nodeIds: null,
  confirmFromNodeId: null,
  openAfterSeconds: 60,
  onReboot: true,
  onAgentDown: true,
  recorderSamples: true,
  recorderMinutes: true,
  publicRouting: true,
  askOtherNodes: true,
  model: "opus",
  maxUsdPerIncident: 2,
  hideIps: false,
  notifyOpened: true,
  notifyAnalyzed: true,
  notifyStillDown: false,
};

export function readIncidentSettings(db: PanelDb): StoredIncidentSettings {
  return { ...defaultIncidentSettings, ...getSetting(db, "incidents") };
}

/** Whether incidents are on and the node is one of the watched ones. */
export function watches(settings: StoredIncidentSettings, nodeId: string): boolean {
  return settings.enabled && (settings.nodeIds === null || settings.nodeIds.includes(nodeId));
}

export function nodeMemory(db: PanelDb, nodeId: string): NodeMemory {
  return getSetting(db, "incidentNodeMemory")?.[nodeId] ?? {};
}

/** Merges `change` into the node's memory; undefined values delete their field. */
export function rememberNode(db: PanelDb, nodeId: string, change: Partial<NodeMemory>): void {
  const all = { ...getSetting(db, "incidentNodeMemory") };
  const next: NodeMemory = { ...all[nodeId] };
  for (const [key, value] of Object.entries(change) as [keyof NodeMemory, number | undefined][]) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  all[nodeId] = next;
  setSetting(db, "incidentNodeMemory", all);
}

/** Drops the memory of nodes that no longer exist. */
export function forgetNodes(db: PanelDb, keep: ReadonlySet<string>): void {
  const all = getSetting(db, "incidentNodeMemory");
  if (!all) return;
  const kept = Object.fromEntries(Object.entries(all).filter(([nodeId]) => keep.has(nodeId)));
  if (Object.keys(kept).length !== Object.keys(all).length) setSetting(db, "incidentNodeMemory", kept);
}
