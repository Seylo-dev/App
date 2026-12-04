// Incidents (since 0.2.27): when a watched node stops answering, reboots or
// loses its agent, the panel opens an incident, looks at it from outside
// while it is down (the panel, the other nodes, public routing), and once
// the node is back reads a fixed set of read-only checks from it and asks
// the AI for the cause. Off until an owner or admin turns it on in
// Settings > Incidents; the analysis uses the assistant's Anthropic key and
// monthly budget (Settings > AI).

import { type Static, Type } from "@sinclair/typebox";
import { defineOp } from "../define";
import { permission } from "../permission";
import { Empty, Id, Timestamp } from "../schemas";

/** Stored in rows: never rename one. */
export const incidentCauses = ["provider_network", "provider_routing", "power", "server", "agent", "planned", "unknown"] as const;
export type IncidentCause = (typeof incidentCauses)[number];
export const IncidentCause = Type.Union(
  incidentCauses.map((cause) => Type.Literal(cause)),
  {
    description:
      "provider_network: the provider stopped carrying the node's traffic (a port, a switch, an uplink). provider_routing: the node's addresses lost their routes (BGP). power: the machine lost power or was reset from outside. server: the machine itself (kernel crash, hardware, out of memory, a full disk). agent: only the panel's agent stopped; the machine kept running. planned: a person or an update did it (a reboot, maintenance). unknown: the evidence does not say.",
  },
);

export const incidentStatuses = ["ongoing", "analyzing", "resolved"] as const;
export const IncidentStatus = Type.Union(
  incidentStatuses.map((status) => Type.Literal(status)),
  {
    description:
      "ongoing: a node is still away. analyzing: every node is back and the analysis runs. resolved: over, with or without an analysis.",
  },
);

/** How the incident was noticed. */
export const IncidentKind = Type.Union([Type.Literal("offline"), Type.Literal("reboot"), Type.Literal("agent_down")], {
  description:
    "offline: the node stopped answering (no agent, no answer from outside). reboot: the node came back with a new boot time. agent_down: the agent was away while the machine still answered.",
});

export const Confidence = Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]);

/** Where the analysis is. */
export const AnalysisState = Type.Union(
  [Type.Literal("waiting"), Type.Literal("running"), Type.Literal("done"), Type.Literal("failed"), Type.Literal("skipped")],
  {
    description:
      "waiting: a node is still away. running: checks and the model are working. done: there is a verdict. failed: it stopped (analysisError says why). skipped: the AI is off, has no key or the budget is used up.",
  },
);

export const incidentChecks = [
  "uptime",
  "previous_boot",
  "kernel_log",
  "oom",
  "link",
  "nic_counters",
  "traffic",
  "recorder",
  "services",
  "logins",
  "updates",
  "bmc",
  "crash_dumps",
  "system_errors",
  "agent_log",
] as const;
export type IncidentCheckName = (typeof incidentChecks)[number];
export const IncidentCheckName = Type.Union(incidentChecks.map((check) => Type.Literal(check)));

export const IncidentNode = Type.Object({
  id: Id,
  /** The node's name now; the name it had when the node is gone. */
  name: Type.String(),
  /** Back (or never away, for a reboot found on reconnect): when it came back. */
  backAt: Type.Union([Timestamp, Type.Null()]),
  /** The node came back with a new boot time. */
  rebooted: Type.Boolean(),
});

export const IncidentSummary = Type.Object({
  id: Id,
  status: IncidentStatus,
  kind: IncidentKind,
  /** The verdict's headline once there is one, before that what the panel saw ("il-tlv stopped answering"). */
  title: Type.String(),
  nodes: Type.Array(IncidentNode),
  /** When the first node was last heard from. */
  startedAt: Timestamp,
  /** When the last node came back; null while ongoing. */
  endedAt: Type.Union([Timestamp, Type.Null()]),
  cause: Type.Union([IncidentCause, Type.Null()]),
  /** A short label the analysis gave its cause ("Power or rack"); null uses the cause's own name. */
  causeLabel: Type.Union([Type.String(), Type.Null()]),
  confidence: Type.Union([Confidence, Type.Null()]),
  analysis: AnalysisState,
});
export type IncidentSummary = Static<typeof IncidentSummary>;

export const ProbeResult = Type.Union([Type.Literal("ok"), Type.Literal("failed"), Type.Literal("partial"), Type.Literal("unknown")]);

export const FirstLook = Type.Object({
  at: Timestamp,
  /** One line, worked out from the checks below without the AI ("Most of the internet lost the route to 203.0.113.0/24"). */
  verdict: Type.String(),
  /** The panel's own connects to the node's address. */
  panel: Type.Array(
    Type.Object({
      nodeId: Id,
      address: Type.String(),
      port: Type.Integer(),
      result: Type.String({ description: "open, refused, timeout or error" }),
      ms: Type.Union([Type.Integer(), Type.Null()]),
    }),
  ),
  /** Other nodes' agents probing the node (ProbeHost). */
  peers: Type.Array(
    Type.Object({
      fromNodeId: Id,
      fromNodeName: Type.String(),
      targetNodeId: Id,
      address: Type.String(),
      sameSubnet: Type.Boolean(),
      pingSent: Type.Integer(),
      pingReceived: Type.Integer(),
      rttMs: Type.Union([Type.Number(), Type.Null()]),
      neighborState: Type.String(),
      tcp: Type.Array(Type.Object({ port: Type.Integer(), result: Type.String() })),
      error: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
  /** Public routing of the node's address (RIPEstat routing-status); null when off or not answered. */
  routing: Type.Union([
    Type.Object({
      nodeId: Id,
      address: Type.String(),
      prefix: Type.String(),
      originAsns: Type.Array(Type.Integer()),
      seenBy: Type.Integer({ description: "RIS peers that see a route to the prefix" }),
      totalPeers: Type.Integer(),
    }),
    Type.Null(),
  ]),
});
export type FirstLook = Static<typeof FirstLook>;

export const EvidenceItem = Type.Object({
  id: Type.String(),
  nodeId: Id,
  check: IncidentCheckName,
  /** "ok": nothing wrong; "finding": the analysis used it; "unavailable": the node cannot run it; "failed": the call failed. */
  status: Type.Union([Type.Literal("ok"), Type.Literal("finding"), Type.Literal("unavailable"), Type.Literal("failed")]),
  /** What the analysis read in it, one line; empty before the analysis or when it said nothing. */
  finding: Type.String(),
  /** The check's output as the node sent it, redacted. */
  output: Type.String(),
  truncated: Type.Boolean(),
  since: Type.Union([Timestamp, Type.Null()]),
  until: Type.Union([Timestamp, Type.Null()]),
  ranAt: Timestamp,
});

export const TimelineEntry = Type.Object({
  at: Timestamp,
  text: Type.String(),
  /** Colors the dot: bad (the problem), good (recovery), info. */
  tone: Type.Union([Type.Literal("bad"), Type.Literal("good"), Type.Literal("info")]),
  nodeId: Type.Union([Id, Type.Null()]),
});

export const Verdict = Type.Object({
  summary: Type.String({ description: "What happened, a short paragraph in plain words." }),
  impact: Type.Array(Type.String()),
  notRelated: Type.Array(Type.String({ description: "What the evidence rules out" })),
  whatToDo: Type.Array(Type.Object({ title: Type.String(), detail: Type.String() })),
  /** A ticket for the provider, when the fault is theirs. */
  ticket: Type.Union([Type.Object({ subject: Type.String(), body: Type.String() }), Type.Null()]),
  timeline: Type.Array(TimelineEntry),
});

export const TrafficSeries = Type.Object({
  nodeId: Id,
  /** Per minute, oldest first, from the node's recorder. */
  minutes: Type.Array(
    Type.Object({
      t: Timestamp,
      rxBps: Type.Number(),
      txBps: Type.Number(),
      /** Share of probes in the minute that got no answer, 0 to 1. */
      gatewayLoss: Type.Number(),
      internetLoss: Type.Number(),
      carrierDown: Type.Boolean(),
    }),
  ),
});

export const Incident = Type.Composite([
  IncidentSummary,
  Type.Object({
    /** When the panel opened it (the grace after startedAt, or the reconnect for a reboot). */
    detectedAt: Timestamp,
    verdict: Type.Union([Verdict, Type.Null()]),
    analysisError: Type.Union([Type.String(), Type.Null()]),
    analyzedAt: Type.Union([Timestamp, Type.Null()]),
    /** Model tier of the last analysis. */
    model: Type.Union([Type.String(), Type.Null()]),
    checksRun: Type.Integer(),
    costUsd: Type.Number(),
    firstLooks: Type.Array(FirstLook),
    evidence: Type.Array(EvidenceItem),
    traffic: Type.Array(TrafficSeries),
    /** What the panel itself saw and did, oldest first. */
    log: Type.Array(TimelineEntry),
  }),
]);
export type Incident = Static<typeof Incident>;

export const IncidentStats = Type.Object({
  /** Incidents that started in the last 30 days, and today (UTC). */
  last30Days: Type.Integer(),
  today: Type.Integer(),
  /** Time nodes were away in the last 30 days, all nodes together and per node. */
  downtimeMs: Type.Integer(),
  downtimeByNode: Type.Array(Type.Object({ nodeId: Id, name: Type.String(), ms: Type.Integer() })),
  /** Analyzed incidents of the last 30 days by cause. */
  byCause: Type.Array(Type.Object({ cause: IncidentCause, count: Type.Integer() })),
  ongoing: Type.Integer(),
});

export const list = defineOp({
  id: "incidents.list",
  kind: "query",
  summary: "List incidents",
  description:
    "Lists node incidents newest first: nodes that stopped answering, rebooted or lost their agent, with the cause the analysis found. Filter by status, node, cause or text; page with nextCursor. Also returns 30-day stats and the nodes being watched.",
  input: Type.Object({
    status: Type.Optional(Type.Union([Type.Literal("ongoing"), Type.Literal("resolved")])),
    nodeId: Type.Optional(Id),
    cause: Type.Optional(IncidentCause),
    q: Type.Optional(Type.String({ maxLength: 100 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 50 })),
    cursor: Type.Optional(Type.String({ maxLength: 64 })),
  }),
  output: Type.Object({
    incidents: Type.Array(IncidentSummary),
    nextCursor: Type.Union([Type.String(), Type.Null()]),
    stats: IncidentStats,
    enabled: Type.Boolean(),
    watching: Type.Array(Type.Object({ id: Id, name: Type.String() })),
  }),
  permission: permission.global("nodes.view"),
  mcp: true,
  audit: false,
});

export const get = defineOp({
  id: "incidents.get",
  kind: "query",
  summary: "Get an incident",
  description:
    "Returns one incident: what the panel saw while the node was away (first looks), the checks it read from the node afterwards (evidence, redacted), the traffic around it and the analysis's verdict with what to do and a ticket draft for the provider.",
  input: Type.Object({ incidentId: Id }),
  output: Incident,
  permission: permission.global("nodes.view"),
  mcp: true,
  audit: false,
});

export const status = defineOp({
  id: "incidents.status",
  kind: "query",
  summary: "Incidents at a glance",
  description: "Whether incidents are on and how many are ongoing, for the sidebar. visible is false for people without nodes.view.",
  input: Empty,
  output: Type.Object({ enabled: Type.Boolean(), visible: Type.Boolean(), ongoing: Type.Integer() }),
  // The handler answers visible false to people without nodes.view.
  permission: permission.signedIn(),
  mcp: false,
  audit: false,
});

export const reanalyze = defineOp({
  id: "incidents.reanalyze",
  kind: "mutation",
  summary: "Analyze an incident again",
  description:
    "Reads the checks from the incident's nodes again and asks the AI for a new verdict, replacing the old one. Only for incidents whose nodes are all back. Costs AI budget (Settings > AI) up to the per-incident limit.",
  input: Type.Object({ incidentId: Id }),
  output: Empty,
  permission: permission.global("nodes.manage"),
  mcp: true,
  audit: true,
});

export const close = defineOp({
  id: "incidents.close",
  kind: "mutation",
  summary: "Close an ongoing incident",
  description:
    "Marks an ongoing incident resolved without waiting for its nodes, for a node that is gone for good. Nothing is analyzed; a node that comes back later opens nothing.",
  input: Type.Object({ incidentId: Id }),
  output: Empty,
  permission: permission.global("nodes.manage"),
  mcp: true,
  audit: true,
});

export const IncidentSettings = Type.Object({
  enabled: Type.Boolean(),
  /** The nodes to watch; null watches every node. */
  nodeIds: Type.Union([Type.Array(Id, { maxItems: 500, uniqueItems: true }), Type.Null()]),
  /** The node whose agent confirms a node is away (and probes it); null picks any other node that is online. */
  confirmFromNodeId: Type.Union([Id, Type.Null()]),
  /** How long the panel waits after losing a node's agent before it opens an incident. */
  openAfterSeconds: Type.Integer({ minimum: 30, maximum: 600 }),
  /** Open one when a node comes back with a new boot time, even after a short absence. */
  onReboot: Type.Boolean(),
  /** Open one when the agent is away while the machine still answers. */
  onAgentDown: Type.Boolean(),
  /** The node's connectivity recorder: 10 s samples (3 days) and per-minute history (14 days). */
  recorderSamples: Type.Boolean(),
  recorderMinutes: Type.Boolean(),
  /** Ask RIPEstat whether the node's addresses are still routed while it is away. */
  publicRouting: Type.Boolean(),
  /** Have other nodes' agents ping and connect to the node while it is away. */
  askOtherNodes: Type.Boolean(),
  model: Type.Union([Type.Literal("opus"), Type.Literal("sonnet")]),
  /** The most one incident's analysis may spend, in US dollars. */
  maxUsdPerIncident: Type.Number({ minimum: 0.1, maximum: 20 }),
  /** Replace public IP addresses before the AI reads the checks. */
  hideIps: Type.Boolean(),
  notifyOpened: Type.Boolean(),
  notifyAnalyzed: Type.Boolean(),
  /** Remind every 15 minutes while a node is still away. */
  notifyStillDown: Type.Boolean(),
});
export type IncidentSettings = Static<typeof IncidentSettings>;

export const SettingsView = Type.Composite([
  IncidentSettings,
  Type.Object({
    nodes: Type.Array(
      Type.Object({
        id: Id,
        name: Type.String(),
        isPanelNode: Type.Boolean(),
        online: Type.Boolean(),
        /** The agent can run the checks and record (an older agent cannot until it updates). */
        agentSupported: Type.Boolean(),
      }),
    ),
    ai: Type.Object({
      /** The assistant is on and has a key: analyses can run. */
      ready: Type.Boolean(),
      monthlyBudgetUsd: Type.Union([Type.Number(), Type.Null()]),
      usedThisMonthUsd: Type.Number(),
    }),
  }),
]);

export const settings = defineOp({
  id: "incidents.settings",
  kind: "query",
  summary: "Get the incident settings",
  description:
    "Returns whether incidents are on, which nodes are watched, how incidents are detected, analyzed and notified, and whether the AI can run.",
  input: Empty,
  output: SettingsView,
  permission: permission.global("settings.view"),
  mcp: true,
  audit: false,
});

export const updateSettings = defineOp({
  id: "incidents.updateSettings",
  kind: "mutation",
  summary: "Change the incident settings",
  description:
    "Turns incidents on or off and changes what is watched, detected, analyzed and notified. Fields left out keep their value. Turning the recorder on or off reaches the nodes with their next settings.",
  input: Type.Partial(IncidentSettings),
  output: SettingsView,
  permission: permission.global("settings.manage"),
  mcp: true,
  audit: true,
});
