// Answers the browser's op requests and sockets from the demo data, so every
// screen renders with the boards' data without a fleet behind the panel.
// Order: per-test overrides, then the panel world (fixtures.ts), picking a
// repository (repos.ts: GitHub App and GitLab repositories, branches,
// creating and connecting an app), the service screens (service.ts), the
// settings screens (settings.ts), incidents (incidents.ts), git credentials
// (git.ts) and Docker Hub (dockerhub.ts). Ops
// without demo data go to the real panel the run started (signed in).
// Sockets: the live socket accepts every subscription and streams a few
// deployment log lines and the assistant's replies (assistant.ts, whose
// handlers a test passes as overrides), and a test can send events on the
// topics the page follows (onLiveSubscribe); like the panel it sends
// heartbeats and answers pings, and silenceLive() plays a path that died
// without a close. Log follow and the terminals answer like an agent.

import type { Page, Route, WebSocketRoute } from "@playwright/test";
import { followAssistantTopic, resetAssistantDemo } from "./assistant";
import { handlers as dockerHubHandlers } from "./dockerhub";
import * as world from "./fixtures";
import { handlers as gitHandlers, resetGitDemo } from "./git";
import { handlers as incidentHandlers, resetIncidentsDemo } from "./incidents";
import { moveCheck, moveStatus } from "./panel-move";
import { DemoRefusal } from "./refusal";
import { handlers as repoHandlers } from "./repos";
import { handlers as serviceHandlers, logEntries } from "./service";
import { fixtures as settingsFixtures } from "./settings";

type Input = Record<string, any>;
export type Handler = (input: Input) => unknown;

/** The theme presets of Settings > Appearance (settings.themePresets, packages/ui/src/styles/theme.css). */
export const presets = ["seylo", "classic", "midnight", "graphite", "clay", "harbor", "orchid", "steel", "marigold", "meadow"] as const;
export type Preset = (typeof presets)[number];
/** Every preset has both halves; "system" follows the page's emulated prefers-color-scheme. */
export const modes = ["light", "dark"] as const;
export type ColorMode = (typeof modes)[number] | "system";

const worldHandlers: Record<string, Handler> = {
  "auth.whoami": () => ({ viewer: world.viewer, via: "session" }),
  "system.info": () => world.systemInfo,
  "nodes.list": () => ({ nodes: world.nodes }),
  // The create forms' node field: what nodes.choices answers for the same nodes.
  "nodes.choices": () => ({
    nodes: world.nodes
      .filter((node) => node.status !== "disabled")
      .map((node) => ({
        id: node.id,
        name: node.name,
        status: node.status,
        wildcardDomain: node.wildcardDomain ?? null,
        arch: node.facts?.arch ?? null,
      })),
  }),
  "nodes.get": (input) => world.nodeDetail(String(input.nodeId ?? "")),
  "nodes.healthReport": () => world.healthReport,
  "nodes.dnsCacheStatus": (input) => world.dnsCacheStatus(String(input.nodeId ?? "")),
  "cleanup.getSchedule": (input) => world.cleanupSchedule(String(input.nodeId ?? "")),
  "cleanup.runs": (input) => world.cleanupRuns(String(input.nodeId ?? "")),
  "hostShell.status": (input) => world.hostShellStatus(String(input.nodeId ?? "")),
  "nodes.listJoinTokens": () => ({ tokens: [] }),
  "nodes.createJoinToken": (input) => ({
    tokenId: "token00000000001",
    token: "seylo_join_8Kq2fT9xLw4mZp",
    // The shape nodes/join-command.ts gives: the install host, pinned to the panel's release with --version.
    command:
      "curl -fsSL https://install.seylo.dev | sudo sh -s -- join --panel 'https://203.0.113.10:3443' --token 'seylo_join_8Kq2fT9xLw4mZp' --version '0.2.0' --pin 'sha256:9f2c4e1b7a3d5f60c8e2b4a6d1f3e5c7a9b0d2f4e6c8a1b3d5f7e9c0a2b4d6f8'",
    // Joins over the IP with the pin already, so no second command (that comes with an active panel domain).
    pinnedCommand: null,
    setPanelCommand: null,
    insecureTransport: false,
    expiresAt: new Date(Date.now() + 58 * 60_000).toISOString(),
    // Build images on this node: on unless the form unticked it (added in 0.2.1).
    canBuild: input.canBuild !== false,
  }),
  // Settings > General > Panel domain: open, as after an install with an active domain (added in 0.2.1).
  "settings.panelAccess": () => panelAccess,
  "settings.updatePanelAccess": (input) => {
    panelAccess = {
      ...panelAccess,
      ...Object.fromEntries(Object.entries(input).filter(([key]) => key !== "savedRecovery")),
    };
    const closed = !panelAccess.serveOnIp;
    panelAccess.actual = {
      ip: closed ? "closed" : "open",
      agentPort: closed && !panelAccess.agentPortOpen ? "closed" : "open",
    };
    panelAccess.lastChange = { at: new Date().toISOString(), reason: "changed in Settings", by: "You" };
    return panelAccess;
  },
  // Settings > General > Move the panel: nothing moving, us-ash-1 can take it (added in 0.2.8).
  "panelMove.status": () => moveStatus(),
  "panelMove.check": (input) => moveCheck(input),
  // Settings > Tailscale: signed in to the owner's tailnet, Serve off (added in 0.2.1).
  "tailscale.get": () => tailscaleStatus,
  "tailscale.setServe": (input) => {
    tailscaleStatus = {
      ...tailscaleStatus,
      serve: input.serve
        ? { wanted: true, state: "active", url: "https://de-fsn-1.tail4f2a9c.ts.net", message: "", panelAnswers: true }
        : { wanted: false, state: "off", url: null, message: "", panelAnswers: false },
      owned: input.serve
        ? { hostPort: "de-fsn-1.tail4f2a9c.ts.net:443", path: "/", proxy: "unix:/var/lib/seylo/panel/tailnet.sock" }
        : null,
    };
    return { tailscale: tailscaleStatus, reopenedUrl: null };
  },
  "tailscale.signIn": () => ({ url: "https://login.tailscale.com/a/1a2b3c4d5e6f", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }),
  "tailscale.setDns": () => {
    tailscaleStatus = { ...tailscaleStatus, acceptDns: false };
    return tailscaleStatus;
  },
  "metrics.nodes": (input) => world.metricsNodes(String(input.range ?? "1h")),
  "metrics.node": (input) => world.metricsNode(String(input.nodeId ?? ""), String(input.range ?? "1h")),
  "projects.list": () => ({ projects: world.projects }),
  "projects.get": (input) => world.projects.find((p) => p.id === input.projectId) ?? world.projects[0],
  "services.list": (input) => ({ services: world.services[String(input.projectId ?? "")] ?? [] }),
  "alerts.list": () => world.alerts,
  "deployments.recent": () => world.recentDeployments,
  "updates.status": () => world.updateStatus,
  "templates.list": (input) => {
    const category = input.category;
    const query = typeof input.query === "string" ? input.query.toLowerCase() : undefined;
    const list = world.templates.templates.filter(
      (t) => (!category || t.category === category) && (!query || t.name.toLowerCase().includes(query)),
    );
    return { templates: list, categories: world.templates.categories };
  },
  "templates.get": () => world.n8nDetail,
  "templates.catalogStatus": () => world.catalogStatus,
  // Nothing new in the demo catalog, and no check due (checkDue false).
  "templates.refreshCatalog": () => world.catalogStatus,
  "templates.checkCatalogIfDue": () => ({ started: false }),
  "templates.preview": () => world.n8nPreview,
  "cliLogin.get": (input) => ({
    request: {
      userCode: input.userCode,
      clientName: "build-laptop (darwin/arm64)",
      requestedFrom: "198.51.100.24",
      status: "pending",
      createdAt: new Date(Date.now() - 40_000).toISOString(),
      expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(),
    },
  }),
};

/** settings.panelAccess as the demo panel (de-fsn-1, panel.acme.dev active) answers it; updatePanelAccess changes it. */
const openPanelAccess = () => ({
  serveOnIp: true,
  agentPortOpen: true,
  onFailure: "reopen",
  panelPort: 3000,
  agentPort: 3443,
  actual: { ip: "open", agentPort: "open" },
  privatePaths: [{ kind: "domain", url: "https://panel.acme.dev", working: true, since: new Date(Date.now() - 3 * 86_400_000).toISOString(), usingNow: false }],
  blocked: [
    {
      code: "notOnPrivatePath",
      message: "You opened the panel on http://203.0.113.10:3000. Open https://panel.acme.dev and sign in there first.",
    },
  ],
  agentPortBlocked: [
    {
      code: "nodesOnAgentPort",
      message: "us-ash-1 connects over the agents' port. It moves to the domain by itself; wait until it shows Connects over the domain.",
      nodeIds: [world.ids.us],
    },
  ],
  reclosesAt: null,
  openReason: null,
  oldDocker: null,
  lastChange: null,
  recovery: {
    sshTunnel: "ssh -L 3000:127.0.0.1:3000 root@203.0.113.10",
    cli: "sudo seylo panel ip-access on",
  },
});
let panelAccess: Record<string, any> = openPanelAccess();

/** tailscale.get for the demo panel node: Running, MagicDNS and HTTPS on, Serve off. */
const runningTailscale = () => ({
  detected: true,
  agentOnline: true,
  agentSupported: true,
  version: "1.104.5",
  minVersion: "1.104.4",
  versionOk: true,
  backendState: "Running",
  tailnet: "acme.dev",
  dnsName: "de-fsn-1.tail4f2a9c.ts.net",
  addresses: ["100.101.42.7", "fd7a:115c:a1e0::6a01:2a07"],
  loginName: "owner@acme.dev",
  tags: [],
  magicDns: true,
  https: true,
  acceptDns: true,
  exitNodeInUse: false,
  advertisesRoutes: false,
  keyExpiry: new Date(Date.now() + 150 * 86_400_000).toISOString(),
  disabledOnServer: false,
  serve: { wanted: false, tailnet: null, onOtherTailnet: false, state: "off", url: null, message: "", panelAnswers: false },
  owned: null,
  viaTailnet: false,
  canManage: true,
  installCommand: "curl -fsSL https://tailscale.com/install.sh | sh",
  grantSnippet: '{\n  "grants": [{ "src": ["owner@acme.dev"], "dst": ["de-fsn-1"], "ip": ["tcp:443"] }]\n}',
  signInUrl: null,
});
let tailscaleStatus: Record<string, any> = runningTailscale();

/** How the panel closes a terminal socket without an exit: its close code and reason, and the closed message before it. */
export interface TerminalDrop {
  /** Default 1011 "closed": the agent's stream failed (the node went away, the agent reconnected). */
  code?: number;
  reason?: string;
  /** The `closed` control message's reason, for example "The session was idle for too long." */
  note?: string;
}

/**
 * Every terminal socket a page opened since installDemo, in order: its kind, whether the page closed it,
 * an end() that plays the process exiting (an exit message, then the server closing the socket), and a
 * drop() that plays the panel closing it for another reason (TerminalDrop).
 */
export const terminalSockets: {
  kind: "console" | "shell";
  closed: boolean;
  end: (exitCode?: number) => Promise<void>;
  drop: (how?: TerminalDrop) => Promise<void>;
}[] = [];

/**
 * The fake agent's answer to a console socket that opens from now on: null
 * attaches as usual; a string plays the panel when the agent refuses the
 * attach at once (ready, then a closed message with this reason, then
 * 1011 "closed"), as for a node that has no container of the service.
 * `refuseNext`: reasons for the next sockets of either kind, one each and
 * before `refuse`, as for an attach that comes while the container is
 * between a restart's stop and start. `closeLateMs`: a refused socket
 * closes this long after its closed message, as when the browser gets the
 * close event late (a slow close handshake behind a proxy or tunnel).
 */
export const terminalAgent: { refuse: string | null; refuseNext: string[]; closeLateMs: number } = {
  refuse: null,
  refuseNext: [],
  closeLateMs: 0,
};

/** The live sockets open now (one per page), for pushLive. */
const liveSockets = new Set<WebSocketRoute>();
/** Live sockets whose path "died" (silenceLive): open for the page, but nothing goes either way. */
const silencedLive = new Set<WebSocketRoute>();
let liveOpened = 0;

/** Closes every open live socket from the panel's side, as a panel restart does; the page reconnects by itself. */
export async function dropLive(): Promise<void> {
  const open = [...liveSockets];
  liveSockets.clear();
  await Promise.all(open.map((ws) => ws.close({ code: 1012, reason: "restarting" }).catch(() => {})));
}

/**
 * Plays a path that dies without a close reaching the browser (a laptop
 * that slept or changed networks, a proxy that lost the connection): the
 * open live sockets stay open for the page, but from now on nothing the
 * panel sends reaches it (events, heartbeats, answers) and nothing it sends
 * is answered. A socket the page opens after this works as usual.
 */
export function silenceLive(): void {
  for (const ws of liveSockets) silencedLive.add(ws);
  liveSockets.clear();
}

/** How many live sockets pages opened since installDemo (a replaced socket counts again). */
export function liveSocketsOpened(): number {
  return liveOpened;
}

/**
 * Sends a live event on a topic to every open page, as the panel does when
 * something changes: { type: "invalidate", ops: ["services.get"] } on
 * service:<id> refetches that service, so a test can move its status on.
 */
export function pushLive(topic: string, event: object): void {
  for (const ws of liveSockets) {
    try {
      ws.send(JSON.stringify({ type: "event", topic, event }));
    } catch {
      liveSockets.delete(ws);
    }
  }
}

/** Puts the panel access, Tailscale and git credential demo state back (installDemo runs it for every page). */
function resetDemoState() {
  panelAccess = openPanelAccess();
  tailscaleStatus = runningTailscale();
  terminalSockets.length = 0;
  terminalAgent.refuse = null;
  terminalAgent.refuseNext = [];
  terminalAgent.closeLateMs = 0;
  liveSockets.clear();
  silencedLive.clear();
  liveOpened = 0;
  resetGitDemo();
  resetAssistantDemo();
  resetIncidentsDemo();
}

const settingsHandlers: Record<string, Handler> = Object.fromEntries(
  Object.entries(settingsFixtures).map(([id, value]) => [id, typeof value === "function" ? (value as Handler) : () => value]),
);

/** The boot data the web app reads from settings.boot when Vite serves it. */
export function bootFor(preset: Preset, accent: string | null = null, colorMode: ColorMode = "light") {
  return {
    name: "Seylo",
    productName: "Seylo",
    hidePoweredBy: false,
    loginMessage: "",
    logoLight: null,
    logoDark: null,
    favicon: null,
    preset,
    colorMode,
    accent,
    customCss: "",
    revision: `demo-${preset}-${colorMode}-${accent ?? "none"}`,
  };
}

function inputOf(route: Route): Input {
  const request = route.request();
  if (request.method() === "GET") {
    const input: Input = {};
    for (const [key, value] of new URL(request.url()).searchParams) input[key] = /^-?\d+$/.test(value) ? Number(value) : value;
    return input;
  }
  try {
    return (request.postDataJSON() as Input | null) ?? {};
  } catch {
    return {};
  }
}

export interface DemoOptions {
  /** Theme preset in settings.boot (the dev server has no injected boot data). */
  preset?: Preset;
  /** Its color mode; light unless set. */
  mode?: ColorMode;
  accent?: string | null;
  /** Answers that win over the demo data, for one test. */
  overrides?: Record<string, Handler>;
  /**
   * Holds each demo answer back this many milliseconds (or as many as the
   * function says for an op id), so loading states stay on screen.
   */
  delay?: number | ((opId: string) => number);
  /**
   * The nodes' live samples on node-live:<id> (the dashboard's Live
   * graphs): "stream" (default) sends one per node every intervalMs,
   * "silent" accepts the topic and sends nothing (older or offline
   * agents), "refuse" answers the subscription with an error.
   */
  nodeLive?: "stream" | "silent" | "refuse";
  /** Milliseconds between live samples (default 2000, as the panel asks agents). */
  nodeLiveIntervalMs?: number;
  /**
   * Called for each topic the page subscribes to on the live socket (not
   * node-live:<id>), with a function that sends an event on it, as the
   * panel would: a test publishes an invalidation on one topic only.
   */
  onLiveSubscribe?: (topic: string, send: (event: object) => void) => void;
  /**
   * The live socket's heartbeat interval: like the panel (0.2.16), it sends
   * a heartbeat this often and answers each ping with one at once. The
   * panel's is 15 s; the demo's is 10 minutes unless set, so a spec that
   * moves the page's clock on (page.clock) does not look like a laptop that
   * slept: the page would replace its socket and refetch everything.
   */
  liveHeartbeatMs?: number;
}

export async function installDemo(page: Page, options: DemoOptions = {}): Promise<void> {
  resetDemoState();
  const tables: Record<string, Handler>[] = [
    options.overrides ?? {},
    options.preset
      ? {
          "settings.boot": () => bootFor(options.preset as Preset, options.accent ?? null, options.mode),
          // Appearance previews what is saved: keep it the same as the boot data.
          "settings.appearance": () => {
            const boot = bootFor(options.preset as Preset, options.accent ?? null, options.mode);
            return { preset: boot.preset, colorMode: boot.colorMode, accent: boot.accent, customCss: "" };
          },
        }
      : {},
    worldHandlers,
    repoHandlers as Record<string, Handler>,
    serviceHandlers as Record<string, Handler>,
    settingsHandlers,
    incidentHandlers as Record<string, Handler>,
    gitHandlers as Record<string, Handler>,
    dockerHubHandlers as Record<string, Handler>,
  ];
  await page.route(/\/api\/v1\/[a-zA-Z]+\.[a-zA-Z]+/, async (route: Route) => {
    const opId = new URL(route.request().url()).pathname.split("/").pop() ?? "";
    const handler = tables.find((table) => table[opId])?.[opId];
    if (!handler) return route.continue();
    const wait = typeof options.delay === "function" ? options.delay(opId) : (options.delay ?? 0);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    let answer: unknown;
    try {
      answer = handler(inputOf(route));
    } catch (error) {
      if (!(error instanceof DemoRefusal)) throw error;
      const body = { error: { code: error.code, message: error.message, details: error.details } };
      return route.fulfill({ status: error.status, contentType: "application/json", body: JSON.stringify(body) });
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runtimeAsStatus(answer)) });
  });
  await installSockets(page, options);
}

/**
 * Keeps the panel's rule for a service's runtimeStatus (0.2.17) in every
 * answer: without a deploy going on (status other than building or
 * deploying) it is the status itself. A test that overrides only the
 * status (stopped, crashed, starting) then gets what a panel would send;
 * one that leaves runtimeStatus out (a panel before 0.2.17) keeps it out.
 */
function runtimeAsStatus(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(runtimeAsStatus);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = runtimeAsStatus(item);
  if ("runtimeStatus" in out && typeof out.status === "string" && out.status !== "building" && out.status !== "deploying") {
    out.runtimeStatus = out.status;
  }
  return out;
}

const encode = (text: string) => Buffer.from(text, "utf8");

async function installSockets(page: Page, options: DemoOptions): Promise<void> {
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    // Assistant replies (demo/assistant.ts) stream on the ai:<id> topics this socket follows,
    // and node-live:<id> streams while followed, like the panel's agent watch.
    const assistantTopics = new Map<string, () => void>();
    const streams = new Map<string, ReturnType<typeof setInterval>>();
    const stopAll = () => {
      for (const timer of streams.values()) clearInterval(timer);
      streams.clear();
    };
    // Nothing reaches the page once the test silenced this socket (silenceLive).
    const send = (text: string) => {
      if (!silencedLive.has(ws)) ws.send(text);
    };
    const heartbeatMs = options.liveHeartbeatMs ?? 10 * 60_000;
    const heartbeat = JSON.stringify({ type: "heartbeat", intervalMs: heartbeatMs });
    const beat = setInterval(() => {
      try {
        send(heartbeat);
      } catch {
        clearInterval(beat);
      }
    }, heartbeatMs);
    liveOpened++;
    liveSockets.add(ws);
    ws.onClose(() => {
      liveSockets.delete(ws);
      silencedLive.delete(ws);
      clearInterval(beat);
      for (const stop of assistantTopics.values()) stop();
      stopAll();
    });
    ws.onMessage((raw) => {
      if (silencedLive.has(ws)) return;
      const message = JSON.parse(String(raw)) as { type: string; topic: string };
      if (message.type === "ping") return send(heartbeat);
      if (message.topic.startsWith("node-live:")) {
        clearInterval(streams.get(message.topic));
        streams.delete(message.topic);
        if (message.type !== "subscribe") return;
        const mode = options.nodeLive ?? "stream";
        if (mode === "refuse") {
          send(JSON.stringify({ type: "error", topic: message.topic, code: "FORBIDDEN", message: "You cannot follow this." }));
          return;
        }
        send(JSON.stringify({ type: "subscribed", topic: message.topic }));
        if (mode === "silent") return;
        const nodeId = message.topic.slice("node-live:".length);
        const sample = () => {
          try {
            send(
              JSON.stringify({ type: "event", topic: message.topic, event: { type: "nodeLive", nodeId, sample: world.liveUsage(nodeId, Date.now()) } }),
            );
          } catch {
            stopAll();
          }
        };
        sample();
        streams.set(message.topic, setInterval(sample, options.nodeLiveIntervalMs ?? 2000));
        return;
      }
      if (message.type === "unsubscribe") {
        assistantTopics.get(message.topic)?.();
        assistantTopics.delete(message.topic);
      }
      if (message.type !== "subscribe") return;
      send(JSON.stringify({ type: "subscribed", topic: message.topic }));
      options.onLiveSubscribe?.(message.topic, (event) => send(JSON.stringify({ type: "event", topic: message.topic, event })));
      if (message.topic.startsWith("ai:") && !assistantTopics.has(message.topic)) {
        assistantTopics.set(
          message.topic,
          followAssistantTopic(message.topic, (text) => send(text)),
        );
      }
      // A running deployment keeps printing build lines on its topic.
      if (message.topic.startsWith("deployment:")) {
        let seq = 9;
        const timer = setInterval(() => {
          const line = { seq, ts: new Date().toISOString(), step: "build", text: `#${seq} exporting layer ${seq - 8}`, error: false };
          seq++;
          try {
            send(JSON.stringify({ type: "event", topic: message.topic, event: { type: "log", lines: [line] } }));
          } catch {
            clearInterval(timer);
          }
          if (seq > 14) clearInterval(timer);
        }, 700);
      }
    });
  });
  await page.routeWebSocket(/\/api\/logs/, (ws) => {
    const all = logEntries(2000);
    for (let i = 0; i < all.length; i += 1000) {
      ws.send(JSON.stringify({ type: "entries", entries: all.slice(i, i + 1000).map((e, j) => ({ ...e, generation: i + j > 1000 ? 43 : 42 })) }));
    }
  });
  await page.routeWebSocket(/\/api\/terminal/, (ws) => {
    const shell = /shell|db/.test(ws.url());
    const entry = {
      kind: shell ? ("shell" as const) : ("console" as const),
      closed: false,
      end: async (exitCode = 0) => {
        ws.send(JSON.stringify({ type: "exit", exitCode }));
        await ws.close({ code: 1000, reason: "the process exited" });
      },
      drop: async ({ code = 1011, reason = "closed", note }: TerminalDrop = {}) => {
        if (note) ws.send(JSON.stringify({ type: "closed", reason: note }));
        await ws.close({ code, reason });
      },
    };
    terminalSockets.push(entry);
    ws.onClose(() => {
      entry.closed = true;
    });
    ws.send(JSON.stringify({ type: "ready", containerId: "c0ffee", generation: 42, user: shell ? "bun" : "", workdir: shell ? "/app" : "" }));
    const refusal = terminalAgent.refuseNext.shift() ?? (shell ? null : terminalAgent.refuse);
    if (refusal !== null) {
      ws.send(JSON.stringify({ type: "closed", reason: refusal }));
      const late = terminalAgent.closeLateMs;
      if (late > 0) setTimeout(() => ws.close({ code: 1011, reason: "closed" }).catch(() => {}), late);
      else void ws.close({ code: 1011, reason: "closed" });
      return;
    }
    if (shell) ws.send(encode("\x1b[32mbun@api\x1b[0m:\x1b[34m/app\x1b[0m$ "));
    else
      for (const line of [
        "Listening on http://0.0.0.0:3000",
        "GET /v1/cart 200 12ms",
        "POST /v1/checkout 201 84ms",
        "\x1b[33mwarn\x1b[0m: Stripe webhook retry 2/5 for evt_3QxK2m",
        "GET /v1/products?page=2 200 9ms",
      ])
        ws.send(encode(`${line}\r\n`));
    ws.onMessage((message) => {
      if (typeof message === "string") return;
      const text = Buffer.from(message).toString("utf8");
      if (shell) ws.send(encode(text === "\r" ? "\r\nbun.lock  dist  node_modules  package.json  src\r\n\x1b[32mbun@api\x1b[0m:\x1b[34m/app\x1b[0m$ " : text));
      else ws.send(encode("cache hits 92.4% · keys 18,204\r\n"));
    });
  });
}
