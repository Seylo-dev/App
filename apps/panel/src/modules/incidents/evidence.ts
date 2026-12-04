// Reading checks from an incident's nodes (AgentService.IncidentCheck): a
// fixed menu of read-only checks the agent runs with its own arguments and
// redacts. Each result is stored as an evidence row, shown on the incident
// page and handed to the analysis. The panel picks a baseline set by what
// happened; the analysis may ask for more from the same menu.

import { timestampDate, timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { incidents as incidentOps } from "@seylo/ops";
import { IncidentCheckKind, type TrafficMinute } from "@seylo/proto";
import { eq } from "drizzle-orm";
import { type IncidentTraffic, incidentEvidence } from "../../db/schema";
import type { Deps } from "../../deps";

type CheckName = incidentOps.IncidentCheckName;

export const checkKinds: Record<CheckName, IncidentCheckKind> = {
  uptime: IncidentCheckKind.UPTIME,
  previous_boot: IncidentCheckKind.PREVIOUS_BOOT,
  kernel_log: IncidentCheckKind.KERNEL_LOG,
  oom: IncidentCheckKind.OOM,
  link: IncidentCheckKind.LINK,
  nic_counters: IncidentCheckKind.NIC_COUNTERS,
  traffic: IncidentCheckKind.TRAFFIC,
  recorder: IncidentCheckKind.RECORDER,
  services: IncidentCheckKind.SERVICES,
  logins: IncidentCheckKind.LOGINS,
  updates: IncidentCheckKind.UPDATES,
  bmc: IncidentCheckKind.BMC,
  crash_dumps: IncidentCheckKind.CRASH_DUMPS,
  system_errors: IncidentCheckKind.SYSTEM_ERRORS,
  agent_log: IncidentCheckKind.AGENT_LOG,
};

/** What each check reads, for the model's tool description. */
export const checkDescriptions: Record<CheckName, string> = {
  uptime: "Boot time, uptime, the last boots and the reboot/shutdown records.",
  previous_boot: "The last journal lines of the previous boot and whether it ended with a clean shutdown.",
  kernel_log: "Kernel messages in the window.",
  oom: "Out-of-memory kills in the window.",
  link: "The main network interface: carrier, speed, duplex, carrier changes.",
  nic_counters: "The main interface's counters now: packets, bytes, errors, drops.",
  traffic: "Per-minute traffic and probe loss in the window, from the agent's recorder.",
  recorder:
    "The recorder's 10 s samples in the window (gateway, 1.1.1.1, carrier, panel connection), with gaps where the agent did not run.",
  services: "Docker, containerd and Wings logs in the window.",
  logins: "SSH logins accepted in the window and how many attempts failed.",
  updates: "Package updates in the window (apt, unattended-upgrades).",
  bmc: "The BMC's hardware event log (power, temperature, memory errors), when ipmitool is installed.",
  crash_dumps: "Kernel crash dumps and pstore records.",
  system_errors: "Error-level journal lines in the window.",
  agent_log: "The panel agent's own log in the window.",
};

export interface CheckWindow {
  since: Date;
  until: Date;
}

export interface CheckResult {
  check: CheckName;
  nodeId: string;
  status: "ok" | "unavailable" | "failed";
  output: string;
  truncated: boolean;
  minutes: TrafficMinute[];
  window: CheckWindow;
}

/** A check runs at most two commands of 20 s each on the agent. */
const checkTimeoutMs = 60_000;
const maxWindowMs = 7 * 24 * 3600_000;

/** The window clamped to what the agent takes: since before until, at most 7 days, nothing in the future. */
export function clampWindow(window: CheckWindow, now = new Date()): CheckWindow {
  const until = new Date(Math.min(window.until.getTime(), now.getTime()));
  const since = new Date(Math.max(Math.min(window.since.getTime(), until.getTime()), until.getTime() - maxWindowMs));
  return { since, until };
}

/** Runs one check on a node. Never throws: an agent that is too old, offline or failing gives a result that says so. */
export async function runCheck(
  deps: Pick<Deps, "agents">,
  nodeId: string,
  check: CheckName,
  window: CheckWindow,
  redactIps: boolean,
): Promise<CheckResult> {
  const clamped = clampWindow(window);
  const base = { check, nodeId, truncated: false, minutes: [] as TrafficMinute[], window: clamped };
  if (!deps.agents.isOnline(nodeId)) return { ...base, status: "failed", output: "The node is offline." };
  if (!deps.agents.supports(nodeId, "incidentCheck")) {
    return {
      ...base,
      status: "unavailable",
      output: "The node runs an agent before 0.2.27, which has no incident checks. Update it to read them.",
    };
  }
  try {
    const res = await deps.agents.call(
      nodeId,
      "incidentCheck",
      { check: checkKinds[check], since: timestampFromDate(clamped.since), until: timestampFromDate(clamped.until), redactIps },
      { timeoutMs: checkTimeoutMs },
    );
    return { ...base, status: res.unavailable ? "unavailable" : "ok", output: res.output, truncated: res.truncated, minutes: res.minutes };
  } catch (error) {
    return { ...base, status: "failed", output: error instanceof Error ? error.message.slice(0, 500) : "The check failed." };
  }
}

/** Baseline checks for a node, by what happened to it. */
export function baselineChecks(kind: "offline" | "reboot" | "agent_down", rebooted: boolean): CheckName[] {
  const checks: CheckName[] = ["uptime", "recorder", "traffic", "link", "kernel_log", "system_errors"];
  if (rebooted || kind === "reboot") checks.push("previous_boot", "crash_dumps", "bmc");
  if (kind === "offline" && !rebooted) checks.push("nic_counters");
  if (kind === "agent_down") checks.push("agent_log", "oom", "services");
  return checks;
}

/** Stores a result as an evidence row; returns its id. */
export function saveEvidence(deps: Pick<Deps, "db">, incidentId: string, result: CheckResult): string {
  const row = deps.db
    .insert(incidentEvidence)
    .values({
      incidentId,
      nodeId: result.nodeId,
      check: result.check,
      status: result.status === "ok" ? "ok" : result.status,
      output: result.output,
      truncated: result.truncated,
      since: result.window.since,
      until: result.window.until,
      ranAt: new Date(),
    })
    .returning({ id: incidentEvidence.id })
    .get();
  return row.id;
}

export function clearEvidence(deps: Pick<Deps, "db">, incidentId: string): void {
  deps.db.delete(incidentEvidence).where(eq(incidentEvidence.incidentId, incidentId)).run();
}

/** The recorder's minutes as the chart's series. */
export function trafficSeries(nodeId: string, minutes: readonly TrafficMinute[]): IncidentTraffic {
  return {
    nodeId,
    minutes: minutes.map((m) => {
      const sent = m.probesSent || 0;
      return {
        t: (m.start ? timestampDate(m.start) : new Date(0)).toISOString(),
        rxBps: (Number(m.rxBytes) * 8) / 60,
        txBps: (Number(m.txBytes) * 8) / 60,
        gatewayLoss: sent > 0 ? m.gatewayLost / sent : 0,
        internetLoss: sent > 0 ? m.internetLost / sent : 0,
        carrierDown: m.carrierDown,
      };
    }),
  };
}
