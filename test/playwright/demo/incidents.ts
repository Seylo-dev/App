// Demo data for Incidents (Main, Incident, Ongoing and Settings boards) in
// the world of fixtures.ts: il-tlv-1 and il-ra-1 sit with one provider and
// had four incidents in the last weeks (a cut port, a routing loss, a power
// loss and a dark rack). The cut port has the full analysis: verdict,
// evidence, traffic and timeline. An ongoing incident (both nodes cut off
// right now) is there by id for its page; a test lists it with
// ongoingList(). Settings keep what a test saves until the next page.
// Addresses are documentation ranges. Loosely typed: Playwright
// transpiles this file without type checks.

import { ids as world } from "./fixtures";
import { DemoRefusal } from "./refusal";

type Input = Record<string, any>;

export const incidentIds = {
  cut: "incnetcut0000001",
  routing: "incrouting000002",
  power: "incpower00000003",
  rack: "incrack000000004",
  ongoing: "incongoing000005",
};
/** A node that is only in the incidents (fixtures.ts has three). */
export const ilRa = "nodeilra10000004";

const tlv = { id: world.il, name: "il-tlv-1" };
const ra = { id: ilRa, name: "il-ra-1" };
const tlvIp = "203.0.113.55";
const raIp = "203.0.113.20";

const node = (n: { id: string; name: string }, backAt: string | null, rebooted = false) => ({ ...n, backAt, rebooted });

const base = {
  verdict: null,
  analysisError: null,
  analyzedAt: null,
  model: null,
  checksRun: 0,
  costUsd: 0,
  firstLooks: [],
  evidence: [],
  traffic: [],
  log: [],
};

const panelProbe = (n: { id: string }, address: string) => [
  { nodeId: n.id, address, port: 22, result: "timeout", ms: null },
  { nodeId: n.id, address, port: 443, result: "timeout", ms: null },
];

/** 12:40 to 13:10, one point a minute: inbound falls to almost nothing 12:51 to 13:00, outbound keeps going. */
function cutTraffic() {
  const start = Date.parse("2026-12-04T12:40:00Z");
  return Array.from({ length: 31 }, (_, i) => {
    const cut = i >= 11 && i <= 19;
    const wave = Math.sin(i / 2.3) * 120_000;
    return {
      t: new Date(start + i * 60_000).toISOString(),
      rxBps: cut ? 1_400 : 2_250_000 + wave + (i === 20 ? 700_000 : 0),
      txBps: cut ? 610_000 : 1_850_000 - wave,
      gatewayLoss: cut ? 1 : 0,
      internetLoss: cut ? 1 : 0,
      carrierDown: false,
    };
  });
}

const evidenceItem = (id: string, check: string, status: string, finding: string, output: string, extra: Input = {}) => ({
  id,
  nodeId: tlv.id,
  check,
  status,
  finding,
  output,
  truncated: false,
  since: "2026-12-04T12:40:00Z",
  until: "2026-12-04T13:10:00Z",
  ranAt: "2026-12-04T13:01:12Z",
  ...extra,
});

const cut = {
  ...base,
  id: incidentIds.cut,
  status: "resolved",
  kind: "offline",
  title: "The provider stopped delivering traffic to the server's port",
  nodes: [node(tlv, "2026-12-04T13:00:17Z")],
  startedAt: "2026-12-04T12:50:57Z",
  endedAt: "2026-12-04T13:00:17Z",
  cause: "provider_network",
  causeLabel: null,
  confidence: "high",
  analysis: "done",
  detectedAt: "2026-12-04T12:51:57Z",
  analyzedAt: "2026-12-04T13:01:48Z",
  model: "opus",
  checksRun: 14,
  costUsd: 0.41,
  verdict: {
    summary:
      "The server did not crash. For 9 minutes nothing reached its network port while the server kept sending. il-ra-1, on the same switch, got no answer from it either, so the cut was on the provider's switch or port. Routing for 203.0.113.0/24 stayed normal and il-ra-1 was not affected.",
    impact: [
      "Players on 52 game servers timed out.",
      "At 13:00 the hourly job restarted the servers that had emptied, all 52 were back by 13:03.",
    ],
    notRelated: ["One game server crashed at 12:48:03, 3 minutes before the cut, a known crash in the game itself."],
    whatToDo: [
      { title: "Send the provider the ticket below.", detail: "" },
      { title: "Nothing to fix on the server.", detail: "Its link, kernel and services stayed healthy the whole time." },
      { title: "If it happens again, ask for the switch port's logs.", detail: "Same window, same port." },
    ],
    ticket: {
      subject: "203.0.113.55 got no inbound traffic, Dec 4 12:50:57 to 13:00:17 UTC",
      body: "Hi, our server 203.0.113.55 received no packets from 12:50:57 to 13:00:17 UTC today. Its link stayed up and it kept sending the whole time. Our server 203.0.113.20 on the same subnet got no ARP reply from it in that window, and routing for 203.0.113.0/24 was normal. Please check the switch port and its logs for that time and tell us what happened.",
    },
    timeline: [
      { at: "2026-12-04T12:50:57Z", text: "Inbound traffic stops, the recorder loses the gateway", tone: "bad", nodeId: tlv.id },
      { at: "2026-12-04T12:51:01Z", text: "il-ra-1 gets no ARP reply from il-tlv-1", tone: "bad", nodeId: ilRa },
      { at: "2026-12-04T12:51:57Z", text: "The panel opens the incident, confirmed by us-ash-1", tone: "info", nodeId: null },
      { at: "2026-12-04T12:52:40Z", text: "First look: no answer from outside, routing normal", tone: "info", nodeId: null },
      { at: "2026-12-04T13:00:17Z", text: "Traffic comes back, the agent reconnects", tone: "good", nodeId: tlv.id },
      { at: "2026-12-04T13:01:48Z", text: "Analysis done", tone: "info", nodeId: null },
    ],
  },
  firstLooks: [
    {
      at: "2026-12-04T12:52:40Z",
      verdict: "No answer from outside while 313 of 322 peers still route 203.0.113.0/24: the node or its port, not routing.",
      panel: panelProbe(tlv, tlvIp),
      peers: [
        {
          fromNodeId: world.us,
          fromNodeName: "us-ash-1",
          targetNodeId: tlv.id,
          address: tlvIp,
          sameSubnet: false,
          pingSent: 4,
          pingReceived: 0,
          rttMs: null,
          neighborState: "",
          tcp: [{ port: 22, result: "timeout" }],
          error: null,
        },
      ],
      routing: { nodeId: tlv.id, address: tlvIp, prefix: "203.0.113.0/24", originAsns: [64500], seenBy: 313, totalPeers: 322 },
    },
  ],
  evidence: [
    evidenceItem("ev01", "uptime", "ok", "No reboot. Up since Dec 3, 02:47", "boot_id unchanged 3f9c2a71\nuptime 1 day, 10:13\nlast -x: no reboot or shutdown since Dec 3 02:47"),
    evidenceItem("ev02", "oom", "ok", "No out-of-memory kills, no swap pressure", 'journalctl -k: 0 "Out of memory" lines\nPSI memory some avg10=0.00'),
    evidenceItem("ev03", "kernel_log", "ok", "No errors or warnings in the window", "journalctl -k -p warning --since 12:40 --until 13:10: no entries"),
    evidenceItem(
      "ev04",
      "link",
      "ok",
      "Stayed up the whole time, no flaps",
      "enp39s0 carrier_changes 4 (same as Dec 3)\nethtool: Link detected: yes, 1000Mb/s full\nrx_errors 0  rx_dropped 0  tx_errors 0",
    ),
    evidenceItem(
      "ev05",
      "traffic",
      "finding",
      "About 0 packets/s in for 9 min, normally 2,700",
      "sar -n DEV -s 12:48 -e 13:02 (1-minute samples)\n12:49  enp39s0  rxpck/s 2731  txpck/s 2588\n12:50  enp39s0  rxpck/s 2380  txpck/s 2290\n12:51  enp39s0  rxpck/s   14  txpck/s  611\n12:55  enp39s0  rxpck/s   13  txpck/s  597\n12:59  enp39s0  rxpck/s   12  txpck/s  598\n13:00  enp39s0  rxpck/s 2266  txpck/s 2240\n13:01  enp39s0  rxpck/s 3120  txpck/s 2900",
    ),
    evidenceItem(
      "ev06",
      "recorder",
      "finding",
      "Gateway, il-ra-1 and the internet all unreachable 12:50:57 to 13:00:17",
      "12:50:47 gw ok 0.3ms  il-ra-1 ok 0.2ms  1.1.1.1 ok 1.9ms\n12:50:57 gw FAIL  il-ra-1 FAIL  1.1.1.1 FAIL  (arp incomplete)\n... 55 more failed rounds ...\n13:00:17 gw ok 0.4ms  il-ra-1 ok 0.2ms  1.1.1.1 ok 2.1ms",
      { truncated: true },
    ),
    evidenceItem("ev07", "logins", "ok", "No logins in the window, 41 failed attempts as usual", "No accepted logins or sessions in the window.\n41 failed login attempts in the window."),
    evidenceItem("ev08", "updates", "ok", "Nothing installed in the window", "apt history: no runs in the window (last run Dec 3 05:20)\nunattended-upgrades: nothing in the window"),
    evidenceItem("ev09", "bmc", "unavailable", "", "ipmitool: no BMC device found", { since: null, until: null }),
    evidenceItem("ev10", "services", "ok", "", "docker: 61 containers running, 0 restarts in the window"),
  ],
  traffic: [{ nodeId: tlv.id, minutes: cutTraffic() }],
  log: [
    { at: "2026-12-04T12:50:57Z", text: "Agent stopped answering", tone: "bad", nodeId: tlv.id },
    { at: "2026-12-04T12:51:57Z", text: "Incident opened, confirmed by us-ash-1", tone: "info", nodeId: null },
    { at: "2026-12-04T13:00:17Z", text: "Agent reconnected", tone: "good", nodeId: tlv.id },
  ],
};

const routing = {
  ...base,
  id: incidentIds.routing,
  status: "resolved",
  kind: "offline",
  title: "The IP block lost its routes outside Israel",
  nodes: [node(tlv, "2026-12-04T07:25:53Z"), node(ra, "2026-12-04T07:25:41Z")],
  startedAt: "2026-12-04T02:34:53Z",
  endedAt: "2026-12-04T07:25:53Z",
  cause: "provider_routing",
  causeLabel: null,
  confidence: "high",
  analysis: "done",
  detectedAt: "2026-12-04T02:35:53Z",
  analyzedAt: "2026-12-04T07:27:02Z",
  model: "opus",
  checksRun: 22,
  costUsd: 0.63,
};

const power = {
  ...base,
  id: incidentIds.power,
  status: "resolved",
  kind: "offline",
  title: "Power lost at the data center, both servers went down",
  nodes: [node(tlv, "2026-11-30T08:23:10Z", true), node(ra, "2026-11-30T08:22:40Z", true)],
  startedAt: "2026-11-30T00:34:02Z",
  endedAt: "2026-11-30T08:23:10Z",
  cause: "power",
  causeLabel: null,
  confidence: "high",
  analysis: "done",
  detectedAt: "2026-11-30T00:35:02Z",
  analyzedAt: "2026-11-30T08:24:30Z",
  model: "opus",
  checksRun: 20,
  costUsd: 0.58,
};

const rack = {
  ...base,
  id: incidentIds.rack,
  status: "resolved",
  kind: "offline",
  title: "Server and its BMC went dark at the same moment",
  nodes: [node(tlv, "2026-11-16T05:25:31Z", true)],
  startedAt: "2026-11-15T23:13:20Z",
  endedAt: "2026-11-16T05:25:31Z",
  cause: "power",
  causeLabel: "Power or rack",
  confidence: "medium",
  analysis: "done",
  detectedAt: "2026-11-15T23:14:20Z",
  analyzedAt: "2026-11-16T05:26:40Z",
  model: "opus",
  checksRun: 12,
  costUsd: 0.37,
};

/** Both nodes cut off 6m 20s ago (whenever the page asks), with a first look. */
function ongoing() {
  const now = Date.now();
  const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
  return {
    ...base,
    id: incidentIds.ongoing,
    status: "ongoing",
    kind: "offline",
    title: "il-tlv-1 and il-ra-1 can't be reached from outside Israel",
    nodes: [node(tlv, null), node(ra, null)],
    startedAt: at(380),
    endedAt: null,
    cause: null,
    causeLabel: null,
    confidence: null,
    analysis: "waiting",
    detectedAt: at(320),
    firstLooks: [
      {
        at: at(260),
        verdict:
          "Only 17 of 322 peers still have a route to 203.0.113.0/24 and nothing answers from outside: the provider's routing, not the servers.",
        panel: [...panelProbe(tlv, tlvIp), ...panelProbe(ra, raIp)],
        peers: [
          {
            fromNodeId: world.us,
            fromNodeName: "us-ash-1",
            targetNodeId: tlv.id,
            address: tlvIp,
            sameSubnet: false,
            pingSent: 4,
            pingReceived: 0,
            rttMs: null,
            neighborState: "",
            tcp: [
              { port: 22, result: "timeout" },
              { port: 443, result: "timeout" },
            ],
            error: null,
          },
          {
            fromNodeId: world.us,
            fromNodeName: "us-ash-1",
            targetNodeId: ilRa,
            address: raIp,
            sameSubnet: false,
            pingSent: 4,
            pingReceived: 0,
            rttMs: null,
            neighborState: "",
            tcp: [{ port: 22, result: "timeout" }],
            error: null,
          },
        ],
        routing: { nodeId: tlv.id, address: tlvIp, prefix: "203.0.113.0/24", originAsns: [64500], seenBy: 17, totalPeers: 322 },
      },
    ],
    log: [
      { at: at(380), text: "Agents stopped answering", tone: "bad", nodeId: null },
      { at: at(320), text: "Incident opened, confirmed by us-ash-1", tone: "info", nodeId: null },
      { at: at(260), text: "First look posted", tone: "info", nodeId: null },
    ],
  };
}

const resolved = [cut, routing, power, rack];

function summary(incident: Input) {
  const { id, status, kind, title, nodes, startedAt, endedAt, cause, causeLabel, confidence, analysis } = incident;
  return { id, status, kind, title, nodes, startedAt, endedAt, cause, causeLabel, confidence, analysis };
}

function stats(list: Input[]) {
  const away = (i: Input) => Date.parse(i.endedAt ?? new Date().toISOString()) - Date.parse(i.startedAt);
  const byNode = new Map<string, { nodeId: string; name: string; ms: number }>();
  for (const incident of list) {
    for (const n of incident.nodes) {
      const entry = byNode.get(n.id) ?? { nodeId: n.id, name: n.name, ms: 0 };
      entry.ms += Date.parse(n.backAt ?? incident.endedAt ?? new Date().toISOString()) - Date.parse(incident.startedAt);
      byNode.set(n.id, entry);
    }
  }
  const causes = new Map<string, number>();
  for (const incident of list) if (incident.cause) causes.set(incident.cause, (causes.get(incident.cause) ?? 0) + 1);
  return {
    last30Days: list.length,
    today: list.filter((i) => i.startedAt.startsWith("2026-12-04")).length,
    downtimeMs: list.reduce((sum, i) => sum + away(i), 0),
    downtimeByNode: [...byNode.values()],
    byCause: [...causes].map(([cause, count]) => ({ cause, count })),
    ongoing: list.filter((i) => i.status === "ongoing").length,
  };
}

/** The list's answer, for a test that wants the ongoing incident (or none at all) in it. */
export function listAnswer(list: Input[], input: Input = {}, enabled = true) {
  const q = typeof input.q === "string" ? input.q.toLowerCase() : "";
  const shown = list.filter(
    (i) =>
      (!input.status || (input.status === "resolved") === (i.status === "resolved")) &&
      (!input.nodeId || i.nodes.some((n: Input) => n.id === input.nodeId)) &&
      (!input.cause || i.cause === input.cause) &&
      (!q || i.title.toLowerCase().includes(q)),
  );
  return {
    incidents: shown.map(summary),
    nextCursor: null,
    stats: stats(list),
    enabled,
    watching: enabled ? [tlv, ra] : [],
  };
}

/** The list with the ongoing incident on top. */
export const ongoingList = () => [ongoing(), ...resolved];

function freshSettings() {
  return {
    enabled: true,
    nodeIds: [tlv.id, ilRa],
    confirmFromNodeId: world.us,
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
}

let saved = freshSettings();
/** What the page asked to change, in order. */
export const incidentCalls: { op: string; input: Input }[] = [];

/** Puts the settings back (installDemo runs it for every page). */
export function resetIncidentsDemo(): void {
  saved = freshSettings();
  incidentCalls.length = 0;
}

function settingsView() {
  return {
    ...saved,
    nodes: [
      { id: world.de, name: "de-fsn-1", isPanelNode: true, online: true, agentSupported: true },
      { id: world.us, name: "us-ash-1", isPanelNode: false, online: true, agentSupported: true },
      { id: tlv.id, name: tlv.name, isPanelNode: false, online: true, agentSupported: true },
      { id: ilRa, name: ra.name, isPanelNode: false, online: true, agentSupported: false },
    ],
    ai: { ready: true, monthlyBudgetUsd: 20, usedThisMonthUsd: 1.64 },
  };
}

export const handlers: Record<string, (input: Input) => unknown> = {
  // Off in the shared world, so the other specs' sidebars stay as they were; the incidents pages still list it (nav-items.ts).
  "incidents.status": () => ({ enabled: false, visible: true, ongoing: 0 }),
  "incidents.list": (input) => listAnswer(resolved, input),
  "incidents.get": (input) => {
    const found = [...resolved, ongoing()].find((i) => i.id === input.incidentId);
    if (!found) throw new DemoRefusal(404, "NOT_FOUND", "Incident not found");
    return structuredClone(found);
  },
  "incidents.reanalyze": (input) => {
    incidentCalls.push({ op: "incidents.reanalyze", input });
    return {};
  },
  "incidents.close": (input) => {
    incidentCalls.push({ op: "incidents.close", input });
    return {};
  },
  "incidents.settings": () => settingsView(),
  "incidents.updateSettings": (input) => {
    incidentCalls.push({ op: "incidents.updateSettings", input });
    saved = { ...saved, ...input };
    return settingsView();
  },
};
