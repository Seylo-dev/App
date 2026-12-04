// Incidents (modules/incidents): a watched node that stays away opens an
// incident with a look from outside, nodes that go away together share one,
// the analysis runs once every node is back with only the fixed checks as
// tools, reboots open one by themselves, and the AI never sees public
// addresses when hideIps is on.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { incidents as incidentOps, type LiveServerMessage } from "@seylo/ops";
import { IncidentCheckKind } from "@seylo/proto";
import { eq } from "drizzle-orm";
import { aiUsage, alerts, auditLog, incidentEvidence, incidentNodes, incidents, jobs, nodes } from "../src/db/schema";
import { compileDesiredState } from "../src/desired";
import type { JobContext } from "../src/jobs/queue";
import { setModelProvider } from "../src/modules/ai/client";
import { defaultAiSettings } from "../src/modules/ai/keys";
import { analyze, maskIps } from "../src/modules/incidents/analyze";
import { detectJob, recheckJob } from "../src/modules/incidents/detect";
import { unionMs } from "../src/modules/incidents/ops";
import { lookVerdict, parseRoutingStatus, setProbeTransport } from "../src/modules/incidents/probe";
import { defaultIncidentSettings } from "../src/modules/incidents/settings";
import { setSetting } from "../src/settings";
import { type ScriptedModel, scriptedModel } from "./ai-fake";
import type { FakeAgent } from "./fake-agent";
import { callOp, createUser, type TestPanel, testPanel } from "./helpers";
import { joinAgent, listen } from "./hub-helpers";

let panel: TestPanel;
let url: string;
let model: ScriptedModel;
const agents: FakeAgent[] = [];
const boot1 = Date.parse("2026-12-01T00:00:00Z");
const boot2 = Date.parse("2026-12-04T12:58:00Z");

/** Addresses the panel's TCP connects reach; the internet anchors by default. */
let answering: Set<string>;

beforeEach(() => {
  answering = new Set(["1.1.1.1", "8.8.8.8", "9.9.9.9"]);
  panel = testPanel();
  url = listen(panel);
  model = scriptedModel();
  setModelProvider(model.provider);
  setProbeTransport({
    connect: async (address) => (answering.has(address) ? { result: "open", ms: 4 } : { result: "timeout", ms: null }),
    fetch: async () =>
      Response.json({
        data: {
          resource: "203.0.113.0/24",
          visibility: { v4: { ris_peers_seeing: 330, total_ris_peers: 340 } },
          origins: [{ origin: 64500 }],
        },
      }),
  });
  setSetting(panel.deps.db, "incidents", { ...defaultIncidentSettings, enabled: true });
});
afterEach(async () => {
  for (const agent of agents.splice(0)) if (!agent.closed) await agent.close();
  setModelProvider(null);
  setProbeTransport({ connect: null, fetch: null });
  panel.close();
});

const ctx = () => panel.deps as JobContext;

async function node(name: string, address: string, options: { bootMs?: number; peer?: "silent" | "answers" } = {}) {
  const agent = await joinAgent(panel, url, { name, facts: { bootTime: timestampFromMs(options.bootMs ?? boot1) } });
  agents.push(agent);
  panel.deps.db.update(nodes).set({ name, publicIpv4: address }).where(eq(nodes.id, agent.nodeId)).run();
  agent.handle("ProbeHost", () =>
    options.peer === "answers"
      ? { pingSent: 3, pingReceived: 3, sameSubnet: true, neighborState: "REACHABLE", tcp: [{ port: 22, result: "open" }] }
      : { pingSent: 3, pingReceived: 0, sameSubnet: true, neighborState: "FAILED", tcp: [{ port: 22, result: "timeout" }] },
  );
  return agent;
}

/** The same node connecting again, with a boot time. */
async function reconnect(agent: FakeAgent, name: string, bootMs: number) {
  const again = await joinAgent(panel, url, { nodeId: agent.nodeId, key: agent.key, name, facts: { bootTime: timestampFromMs(bootMs) } });
  agents.push(again);
  again.handle("IncidentCheck", (req: { check: IncidentCheckKind }) => {
    if (req.check === IncidentCheckKind.RECORDER)
      return { output: "12:50:10-12:59:30 (57 samples) gateway lost, internet lost, carrier up, panel disconnected" };
    if (req.check === IncidentCheckKind.BMC) return { output: "ipmitool is not installed.", unavailable: true };
    if (req.check === IncidentCheckKind.TRAFFIC) {
      return {
        output: "minutes",
        minutes: [
          {
            start: timestampFromMs(Date.parse("2026-12-04T12:50:00Z")),
            rxBytes: 7_500_000n,
            txBytes: 750_000n,
            probesSent: 6,
            gatewayLost: 6,
            internetLost: 6,
          },
        ],
      };
    }
    return { output: `output of ${IncidentCheckKind[req.check]} from 203.0.113.10` };
  });
  return again;
}

async function goAway(agent: FakeAgent) {
  await agent.close();
  for (let i = 0; i < 100 && panel.deps.agents.isOnline(agent.nodeId); i++) await Bun.sleep(5);
}

const incidentRows = () => panel.deps.db.select().from(incidents).all();

function aiOn() {
  setSetting(panel.deps.db, "ai", {
    ...defaultAiSettings,
    enabled: true,
    keySealed: panel.deps.secrets.seal("sk-ant-test", "ai.anthropic-key"),
  });
}

const verdict = (extra: Record<string, unknown> = {}) => ({
  title: "Provider stopped delivering traffic to the server's port",
  cause: "provider_network",
  confidence: "high",
  summary: "The recorder kept sampling while the gateway stopped answering for 9 minutes. The machine ran the whole time.",
  impact: ["Every service on il-tlv was unreachable"],
  notRelated: ["Power: no reboot"],
  whatToDo: [{ title: "Open a ticket", detail: "Send the draft below." }],
  ticket: { subject: "Port down 12:50-12:59 UTC", body: "Server 203.0.113.10 lost its uplink." },
  timeline: [{ at: "2026-12-04T12:50:10Z", text: "Gateway stopped answering", tone: "bad", node: "il-tlv" }],
  evidence: [{ id: "E2", finding: "Gateway lost for 57 samples while the machine ran" }],
  ...extra,
});

describe("detection", () => {
  test("a node that stays away opens an incident with a first look from the other nodes", async () => {
    const tlv = await node("il-tlv", "45.137.10.10");
    const eu = await node("startapp-eu", "45.137.10.11");
    const feed: LiveServerMessage[] = [];
    panel.deps.live.subscribe({ id: crypto.randomUUID(), send: (m) => feed.push(m) }, "panel");
    await goAway(tlv);
    await detectJob.run({ nodeId: tlv.nodeId, since: String(Date.now() - 60_000) }, ctx());

    const [row] = incidentRows();
    expect(row).toMatchObject({ status: "ongoing", kind: "offline", title: "il-tlv stopped answering", analysis: "waiting" });
    expect(row?.firstLooks).toHaveLength(1);
    expect(row?.firstLooks[0]?.verdict).toContain("does not answer even on its own network");
    expect(row?.firstLooks[0]?.routing).toMatchObject({ prefix: "203.0.113.0/24", seenBy: 330, totalPeers: 340, originAsns: [64500] });
    expect(eu.requests("ProbeHost")[0]).toMatchObject({ address: "45.137.10.10", pingCount: 3 });
    const opened = panel.deps.db.select().from(alerts).where(eq(alerts.event, "incident_opened")).all();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ link: `/incidents/${row?.id}`, nodeId: tlv.nodeId, severity: "error" });
    expect(feed.some((m) => m.type === "event" && m.event.type === "invalidate" && m.event.ops.includes("incidents.status"))).toBe(true);
  });

  test("a node back within the grace opens nothing, nor does a node nobody watches", async () => {
    const tlv = await node("il-tlv", "203.0.113.10");
    await goAway(tlv);
    await reconnect(tlv, "il-tlv", boot1);
    await detectJob.run({ nodeId: tlv.nodeId, since: String(Date.now()) }, ctx());
    expect(incidentRows()).toHaveLength(0);

    const ra = await node("il-ra", "203.0.113.20");
    setSetting(panel.deps.db, "incidents", { ...defaultIncidentSettings, enabled: true, nodeIds: [tlv.nodeId] });
    await goAway(ra);
    await detectJob.run({ nodeId: ra.nodeId, since: String(Date.now()) }, ctx());
    expect(incidentRows()).toHaveLength(0);
  });

  test("the machine answering the panel while the agent is away is agent_down, and never grouped", async () => {
    const tlv = await node("il-tlv", "203.0.113.10");
    await node("startapp-eu", "203.0.113.11", { peer: "answers" });
    await goAway(tlv);
    // Only another node reaches it: the network between the panel and the node.
    await detectJob.run({ nodeId: tlv.nodeId, since: String(Date.now()) }, ctx());
    expect(incidentRows()[0]).toMatchObject({ kind: "offline" });
    expect(incidentRows()[0]?.firstLooks[0]?.verdict).toContain("answers from startapp-eu but not from the panel");

    panel.deps.db.delete(incidents).run();
    answering.add("203.0.113.10");
    await detectJob.run({ nodeId: tlv.nodeId, since: String(Date.now()) }, ctx());
    expect(incidentRows()[0]).toMatchObject({ kind: "agent_down", title: "il-tlv: the agent stopped, the machine still answers" });

    setSetting(panel.deps.db, "incidents", { ...defaultIncidentSettings, enabled: true, onAgentDown: false });
    panel.deps.db.delete(incidents).run();
    await detectJob.run({ nodeId: tlv.nodeId, since: String(Date.now()) }, ctx());
    expect(incidentRows()).toHaveLength(0);
  });

  test("a panel that lost its own network opens nothing and tries again until it is back", async () => {
    const tlv = await node("il-tlv", "203.0.113.10");
    const ra = await node("il-ra", "203.0.113.20");
    await goAway(tlv);
    await goAway(ra);
    answering.clear();
    const since = String(Date.now() - 60_000);
    await detectJob.run({ nodeId: tlv.nodeId, since }, ctx());
    expect(incidentRows()).toHaveLength(0);
    const retry = panel.deps.db
      .select()
      .from(jobs)
      .where(eq(jobs.dedupeKey, `incident-detect:${tlv.nodeId}:cut-off:1`))
      .get();
    expect(retry?.payload).toMatchObject({ nodeId: tlv.nodeId, since, tries: 1 });

    // The panel's network is back and the node is still away: the incident opens, from when it left.
    answering = new Set(["1.1.1.1"]);
    await detectJob.run({ nodeId: tlv.nodeId, since, tries: 1 }, ctx());
    const [row] = incidentRows();
    expect(row).toMatchObject({ kind: "offline", startedAt: new Date(Number(since)) });
    expect(row?.log.map((e) => e.text)).toContainEqual(expect.stringContaining("Opened late: the panel itself had no network"));
  });

  test("nodes that go away together share one incident; rechecks remind while they stay away", async () => {
    const tlv = await node("il-tlv", "203.0.113.10");
    const ra = await node("il-ra", "203.0.113.20");
    await node("startapp-eu", "198.51.100.5");
    setSetting(panel.deps.db, "incidents", { ...defaultIncidentSettings, enabled: true, notifyStillDown: true });
    await goAway(tlv);
    await goAway(ra);
    const since = Date.now() - 70_000;
    await detectJob.run({ nodeId: tlv.nodeId, since: String(since) }, ctx());
    await detectJob.run({ nodeId: ra.nodeId, since: String(since + 20_000) }, ctx());
    const rows = incidentRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toBe("il-tlv and il-ra stopped answering");
    expect(panel.deps.db.select().from(incidentNodes).all()).toHaveLength(2);

    await recheckJob.run({ incidentId: rows[0]?.id as string }, ctx());
    const still = panel.deps.db.select().from(alerts).where(eq(alerts.event, "incident_still_down")).all();
    expect(still).toHaveLength(1);
    expect(still[0]?.title).toContain("il-tlv and il-ra still away after");
    expect(incidentRows()[0]?.firstLooks).toHaveLength(3);
  });

  test("a reboot shorter than the grace opens a reboot incident; one a person started opens none", async () => {
    aiOn();
    model.script.push([
      { type: "tool_use", id: "v", name: "submit_verdict", input: verdict({ cause: "power", title: "The server lost power" }) },
    ]);
    const tlv = await node("il-tlv", "203.0.113.10");
    await goAway(tlv);
    await reconnect(tlv, "il-tlv", boot2);
    const [row] = incidentRows();
    expect(row).toMatchObject({ kind: "reboot", status: "analyzing", title: "il-tlv restarted" });
    expect(panel.deps.db.select().from(incidentNodes).get()).toMatchObject({ rebooted: true });

    panel.deps.db.delete(incidents).run();
    panel.deps.db
      .insert(auditLog)
      .values({
        at: new Date(),
        actorType: "user",
        actorLabel: "owner",
        opId: "nodes.reboot",
        input: { nodeId: tlv.nodeId },
        outcome: "ok",
        durationMs: 1,
      } as never)
      .run();
    const back = agents.at(-1) as FakeAgent;
    await goAway(back);
    await reconnect(tlv, "il-tlv", boot2 + 3_600_000);
    expect(incidentRows()).toHaveLength(0);
  });
});

describe("analysis", () => {
  async function outage() {
    const tlv = await node("il-tlv", "203.0.113.10");
    await node("startapp-eu", "198.51.100.5");
    await goAway(tlv);
    await detectJob.run({ nodeId: tlv.nodeId, since: String(Date.now() - 600_000) }, ctx());
    await reconnect(tlv, "il-tlv", boot1);
    const row = incidentRows()[0];
    if (!row) throw new Error("no incident");
    expect(row.status).toBe("analyzing");
    return { tlv, id: row.id };
  }

  test("reads the baseline, lets the model run more checks, saves the verdict and notifies", async () => {
    aiOn();
    model.script.push(
      [{ type: "tool_use", id: "c1", name: "run_check", input: { node: "il-tlv", check: "logins" } }],
      [{ type: "tool_use", id: "v", name: "submit_verdict", input: verdict() }],
    );
    const { id } = await outage();
    await analyze(panel.deps, id);

    const row = incidentRows()[0];
    expect(row).toMatchObject({ status: "resolved", analysis: "done", cause: "provider_network", confidence: "high", model: "opus" });
    expect(row?.title).toBe("Provider stopped delivering traffic to the server's port");
    expect(row?.verdict?.timeline[0]?.nodeId).toBeTruthy();
    expect(row?.traffic[0]?.minutes[0]).toMatchObject({ rxBps: 1_000_000, gatewayLoss: 1 });
    const evidence = panel.deps.db.select().from(incidentEvidence).where(eq(incidentEvidence.incidentId, id)).all();
    expect(evidence.map((e) => e.check)).toContain("logins");
    expect(evidence.find((e) => e.check === "recorder")).toMatchObject({ status: "finding" });
    expect(row?.checksRun).toBe(evidence.length);

    // Only the two fixed tools, Opus with adaptive thinking.
    expect(model.calls[0]?.tools?.map((t) => ("name" in t ? t.name : null))).toEqual(["run_check", "submit_verdict"]);
    expect(model.calls[0]).toMatchObject({ model: "claude-opus-5-5", thinking: { type: "adaptive" } });
    const usage = panel.deps.db.select().from(aiUsage).all();
    expect(usage).toHaveLength(2);
    expect(usage.every((u) => u.source === "incidents" && u.userId === null && u.conversationId === null)).toBe(true);
    expect(row?.costMicroUsd).toBe(usage.reduce((s, u) => s + u.costMicroUsd, 0));
    expect(panel.deps.db.select().from(alerts).where(eq(alerts.event, "incident_analyzed")).get()?.title).toBe(
      "il-tlv: Provider stopped delivering traffic to the server's port",
    );
  });

  test("a verdict that does not fit the schema is sent back; with the AI off the checks are still read", async () => {
    aiOn();
    model.script.push(
      [{ type: "tool_use", id: "v1", name: "submit_verdict", input: { title: "x" } }],
      [{ type: "tool_use", id: "v2", name: "submit_verdict", input: verdict() }],
    );
    const { id } = await outage();
    await analyze(panel.deps, id);
    const second = model.calls[1]?.messages.at(-1)?.content as { is_error?: boolean; content: string }[];
    expect(second[0]?.is_error).toBe(true);
    expect(incidentRows()[0]?.analysis).toBe("done");

    setSetting(panel.deps.db, "ai", defaultAiSettings);
    await analyze(panel.deps, id);
    const row = incidentRows()[0];
    expect(row).toMatchObject({ analysis: "skipped", status: "resolved" });
    expect(row?.analysisError).toContain("Settings > AI");
    expect(panel.deps.db.select().from(incidentEvidence).all().length).toBeGreaterThan(3);
  });

  test("hideIps: the model never reads a public address, the verdict gets it back", async () => {
    aiOn();
    setSetting(panel.deps.db, "incidents", { ...defaultIncidentSettings, enabled: true, hideIps: true });
    model.script.push([
      { type: "tool_use", id: "v", name: "submit_verdict", input: verdict({ summary: "The uplink of ip-1 went down for nine minutes." }) },
    ]);
    const { id } = await outage();
    await analyze(panel.deps, id);
    expect(JSON.stringify(model.calls[0]?.messages)).not.toContain("203.0.113.10");
    expect(incidentRows()[0]?.verdict?.summary).toBe("The uplink of 203.0.113.10 went down for nine minutes.");
    // The stored evidence keeps the address for the owner.
    expect(
      panel.deps.db
        .select()
        .from(incidentEvidence)
        .all()
        .some((e) => e.output.includes("203.0.113.10")),
    ).toBe(true);
  });

  test("the limit per analysis ends it with what it has", async () => {
    aiOn();
    setSetting(panel.deps.db, "incidents", { ...defaultIncidentSettings, enabled: true, maxUsdPerIncident: 0.1 });
    // Each scripted call costs about 0.0081 dollars on Opus (1000 in, 200 out, 500 cache reads): 0.1 * 0.8 is reached after 10.
    for (let i = 0; i < 12; i++)
      model.script.push([
        {
          type: "tool_use",
          id: `c${i}`,
          name: "run_check",
          input: { node: "il-tlv", check: "oom", since: `2026-12-04T1${i % 10}:00:00Z` },
        },
      ]);
    const { id } = await outage();
    await analyze(panel.deps, id);
    const last = model.calls.at(-1);
    expect(last?.tools?.map((t) => ("name" in t ? t.name : null))).toEqual(["submit_verdict"]);
    expect(incidentRows()[0]).toMatchObject({ analysis: "failed" });
  });
});

describe("ops", () => {
  test("status, list stats, reanalyze, close and settings", async () => {
    const owner = await createUser(panel, "owner");
    const member = await createUser(panel, "member");
    const tlv = await node("il-tlv", "203.0.113.10");
    await goAway(tlv);
    await detectJob.run({ nodeId: tlv.nodeId, since: String(Date.now() - 600_000) }, ctx());
    const id = incidentRows()[0]?.id as string;

    expect((await callOp(panel, incidentOps.status, {}, { cookie: owner.cookie })).body).toEqual({
      enabled: true,
      visible: true,
      ongoing: 1,
    });
    expect((await callOp(panel, incidentOps.status, {}, { cookie: member.cookie })).body).toEqual({
      enabled: true,
      visible: false,
      ongoing: 0,
    });
    expect((await callOp(panel, incidentOps.list, {}, { cookie: member.cookie })).status).toBe(403);

    const listed = await callOp(panel, incidentOps.list, { status: "ongoing" }, { cookie: owner.cookie });
    expect(listed.body.incidents).toHaveLength(1);
    expect(listed.body.stats).toMatchObject({ last30Days: 1, ongoing: 1 });
    expect(listed.body.stats.downtimeByNode[0]).toMatchObject({ nodeId: tlv.nodeId, name: "il-tlv" });
    expect((await callOp(panel, incidentOps.list, { q: "nothing like it" }, { cookie: owner.cookie })).body.incidents).toHaveLength(0);

    expect((await callOp(panel, incidentOps.reanalyze, { incidentId: id }, { cookie: owner.cookie })).status).toBe(409);
    expect((await callOp(panel, incidentOps.close, { incidentId: id }, { cookie: owner.cookie })).status).toBe(200);
    expect(incidentRows()[0]).toMatchObject({ status: "resolved", analysis: "skipped" });
    const got = await callOp(panel, incidentOps.get, { incidentId: id }, { cookie: owner.cookie });
    expect(got.body.log.at(-1).text).toBe("Closed by owner");

    const bad = await callOp(panel, incidentOps.updateSettings, { nodeIds: ["aaaaaaaaaaaaaaaa"] }, { cookie: owner.cookie });
    expect(bad.status).toBe(400);
    const saved = await callOp(panel, incidentOps.updateSettings, { model: "sonnet", nodeIds: [tlv.nodeId] }, { cookie: owner.cookie });
    expect(saved.body).toMatchObject({ model: "sonnet", nodeIds: [tlv.nodeId], enabled: true, ai: { ready: false } });
    expect(saved.body.nodes.find((n: { id: string }) => n.id === tlv.nodeId)).toMatchObject({ name: "il-tlv", online: false });
  });

  test("the recorder is switched on for watched nodes only", async () => {
    const tlv = await node("il-tlv", "203.0.113.10");
    const eu = await node("startapp-eu", "198.51.100.5");
    const owner = await createUser(panel, "owner");
    await callOp(panel, incidentOps.updateSettings, { nodeIds: [tlv.nodeId], recorderMinutes: false }, { cookie: owner.cookie });
    const options = { revision: 9n, secrets: panel.deps.secrets, contributors: panel.deps.agents.desired.contributors() };
    expect(compileDesiredState(panel.deps.db, tlv.nodeId, options).settings?.connectivity).toMatchObject({ samples: true, minutes: false });
    expect(compileDesiredState(panel.deps.db, eu.nodeId, options).settings?.connectivity).toBeUndefined();
    setSetting(panel.deps.db, "incidents", { ...defaultIncidentSettings, enabled: false });
    expect(compileDesiredState(panel.deps.db, tlv.nodeId, options).settings?.connectivity).toBeUndefined();
  });
});

describe("helpers", () => {
  test("maskIps names each public address once and leaves private ones and times alone", () => {
    const names = new Map<string, string>();
    const text = "from 203.0.113.10 to 10.0.0.1 and 203.0.113.10, v6 2a01:4f8:1:2::3 at 12:50:10, mac aa:bb:cc:dd:ee:ff, fe80::1";
    expect(maskIps(text, names)).toBe("from ip-1 to 10.0.0.1 and ip-1, v6 ip-2 at 12:50:10, mac aa:bb:cc:dd:ee:ff, fe80::1");
  });

  test("unionMs counts overlapping outages once", () => {
    expect(
      unionMs([
        [0, 10],
        [5, 20],
        [30, 40],
      ]),
    ).toBe(30);
    expect(unionMs([])).toBe(0);
  });

  test("routing status and the rule-based verdict", () => {
    const routing = parseRoutingStatus("n", "203.0.113.10", {
      resource: "203.0.113.0/24",
      visibility: { v4: { ris_peers_seeing: 17, total_ris_peers: 322 } },
      origins: [{ origin: 12400 }],
    });
    expect(routing).toMatchObject({ prefix: "203.0.113.0/24", seenBy: 17, totalPeers: 322, originAsns: [12400] });
    expect(parseRoutingStatus("n", "203.0.113.10", { visibility: {} })).toBeNull();
    const look = { at: "", verdict: "", panel: [], peers: [], routing };
    expect(lookVerdict(look, [{ nodeId: "n", name: "il-tlv", address: "203.0.113.10" }])).toContain(
      "Most of the internet lost the route to 203.0.113.0/24 (17 of 322",
    );
  });
});
