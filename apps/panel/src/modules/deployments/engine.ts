// The deploy runner: a small state machine per deployment that survives
// panel restarts. Nothing waits in memory for long: every step is written
// to the deployment row, and the runner is kicked again by agent events
// (build and deploy progress, state changes), by the ops, and by the
// deployments.tick job (timeouts, and recovery after a restart).
//
//   queued     waits until no other deploy of the service runs, then starts
//   building   a node builds and pushes to the panel registry; its stream
//              gives log lines, and the durable BuildProgress gives the result.
//              The build row is queued until the node's agent has a slot
//              for it (Builds at once) and reports a stage after the slot,
//              then running (builds/slots.ts)
//   deploying  the service's target deployment is switched to this one and
//              the desired state is marked dirty; each node reports the
//              rollout (DeployProgress, then its state)
//   live       every node serves it; the previous live one is superseded
//   failed / cancelled   the target goes back to the live deployment, so
//              the old version keeps serving
//
// Runs of one service are serialized (one chain per service), so two kicks
// can never start the same deployment twice.

import { open as openFile } from "node:fs/promises";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { OpError } from "@seylo/ops";
import {
  type BuildProgress,
  BuildStage,
  type DeployProgress,
  DeployStage,
  HealthState,
  InstanceState,
  ServicePhase,
  UploadBuildContextRequestSchema,
} from "@seylo/proto";
import { and, asc, desc, eq, inArray, isNull, max, ne } from "drizzle-orm";
import type { AgentStream } from "../../agent-hub/calls";
import {
  builds,
  type DeployNodeResult,
  type DeployStep,
  deployments,
  nodes,
  type PortFollow,
  type PortMove,
  servicePlacements,
  services,
  sourceUploads,
} from "../../db/schema";
import type { Deps } from "../../deps";
import type { RefusedSpec } from "../../desired";
import { serviceSubject } from "../alerts/subject";
import { checkWaitingDomains } from "../domains/no-route";
import { sealDeploymentEnv } from "../env/desired";
import { recordBuiltCommit, reusedImageOf, withReusedCommit } from "../env/git-sha";
import { panelServiceId } from "../nodes/panel-service";
import { moveAccessToNode } from "../services/access-move";
import { dataVolumes, writeSpec } from "../services/insert";
import { assertMoveCancellable, cancelMoveRun, isNodeMove } from "../services/move-runs";
import { nodesWithoutIsolation } from "../services/network";
import { accessText, livePortsOf, mainPortChange, movePointed, pointedAt, pointsAny } from "../services/port-move";
import { restoreProjectMove } from "../services/project-move-restore";
import { loadService, type ServiceRow } from "../services/rows";
import { assertImageAllowed } from "../services/source-guard";
import { needsBuild, readRunSettings, readSpec, runSettingsOf, withFirstPort } from "../services/spec";
import { reportedFailure, sentence, stateFailureReason } from "./failure";
import { reportedHealth, reportedWaitMs } from "./image-health";
import { appendLog, LineSplitter, maxLineLength, publishLog, writeLog } from "./logs";
import { registryGcJobType } from "./registry-gc";
import { pickBuildNode, resolveBuild, sourceBranch } from "./source";
import { closeSteps, type DeploymentRow, initialSteps, isFinal, publishBuildQueue, publishDeploymentChange, setStep } from "./store";

/** A build that has not finished this long after its start failed. */
export const buildTimeoutMs = 90 * 60_000;
/**
 * A build still queued this long after its dispatch failed, however its
 * node's queue moves: the node lost it (its agent restarted twice while it
 * waited, or the runner could not hand it over again) and goes on with the
 * builds behind it. Far above a real wait: each build ahead holds its slot
 * for at most the agent's 45-minute build timeout.
 */
export const queuedBuildTimeoutMs = 4 * buildTimeoutMs;
/**
 * Extra time on top of the health timeout for pulling and switching: a
 * target node that reports no progress for the health timeout plus this
 * fails the rollout (checkRollout's watchdog).
 */
const rolloutGraceMs = 5 * 60_000;
/** A rollout fails this many watchdog periods after it started, however it progresses. */
const rolloutStages = 3;
/** Progress lines a build remembers as logged (builds.progress_logged); an agent sends about five per run. */
const maxProgressLogged = 64;
/** Longest run id kept in a progress key (an agent's is 16 hex digits). */
const maxRunIdLength = 64;

export interface Engine {
  /** Advances a deployment as far as it can go now. Never throws. */
  kick(deploymentId: string): void;
  /** Resolves when no kick is running (tests). */
  idle(): Promise<void>;
  /** Called by the build stream and agent events. */
  readonly deps: Deps;
}

interface EngineState {
  deps: Deps;
  chains: Map<string, Promise<void>>;
  /** Build ids whose stream is being read in this process. */
  streams: Map<string, { cancel(): void }>;
  /** Builds this process already tried to re-attach to after a restart. */
  reattached: Set<string>;
  pending: Set<Promise<void>>;
}

const engines = new WeakMap<object, EngineState>();

export function engineFor(deps: Deps): Engine {
  let state = engines.get(deps.db);
  if (!state) {
    state = { deps, chains: new Map(), streams: new Map(), reattached: new Set(), pending: new Set() };
    engines.set(deps.db, state);
  }
  // The latest deps win: tests swap deps.agents for a fake before any op runs.
  state.deps = deps;
  const s = state;
  return {
    get deps() {
      return s.deps;
    },
    kick: (deploymentId) => kick(s, deploymentId),
    async idle() {
      while (s.pending.size > 0) await Promise.allSettled([...s.pending]);
    },
  };
}

function kick(s: EngineState, deploymentId: string): void {
  const row = s.deps.db.select({ serviceId: deployments.serviceId }).from(deployments).where(eq(deployments.id, deploymentId)).get();
  if (!row) return;
  const previous = s.chains.get(row.serviceId) ?? Promise.resolve();
  const next = previous
    .then(() => advance(s, deploymentId))
    .catch((error) => s.deps.logger.error({ err: error, deploymentId }, "deploy runner failed"));
  s.chains.set(row.serviceId, next);
  s.pending.add(next);
  void next.finally(() => {
    s.pending.delete(next);
    if (s.chains.get(row.serviceId) === next) s.chains.delete(row.serviceId);
  });
}

function load(s: EngineState, id: string): DeploymentRow | undefined {
  return s.deps.db.select().from(deployments).where(eq(deployments.id, id)).get();
}

function save(s: EngineState, id: string, patch: Partial<typeof deployments.$inferInsert>): DeploymentRow {
  return s.deps.db.update(deployments).set(patch).where(eq(deployments.id, id)).returning().get();
}

function log(s: EngineState, d: DeploymentRow, step: DeployStep["key"], text: string, error = false) {
  appendLog(s.deps, d.serviceId, d.id, step, text.split("\n"), error);
}

function nodeName(s: EngineState, nodeId: string): string {
  return s.deps.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get()?.name ?? "removed node";
}

async function advance(s: EngineState, id: string): Promise<void> {
  const d = load(s, id);
  if (!d || isFinal(d.status)) return;
  const svc = s.deps.db.select().from(services).where(eq(services.id, d.serviceId)).get();
  if (!svc) return void finish(s, d, "cancelled", "The service was deleted.");

  switch (d.status) {
    case "queued":
      return start(s, d);
    case "building":
      return checkBuild(s, d);
    case "deploying":
      return checkRollout(s, d);
  }
}

/** Starts a queued deployment unless another one of the service is ahead of it. */
async function start(s: EngineState, d: DeploymentRow): Promise<void> {
  const { db } = s.deps;
  const ahead = db
    .select({ id: deployments.id, status: deployments.status, createdAt: deployments.createdAt })
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, d.serviceId),
        inArray(deployments.status, ["queued", "building", "deploying"]),
        ne(deployments.id, d.id),
      ),
    )
    .all();
  if (
    ahead.some(
      (o) => o.status !== "queued" || o.createdAt < d.createdAt || (o.createdAt.getTime() === d.createdAt.getTime() && o.id < d.id),
    )
  )
    return;
  // A move copies volumes first (services/move.ts); it kicks again when done.
  if (d.moveCopying) return;
  // Deployments it waits for (a template's database) kick it when they finish.
  if (d.waitFor.length > 0) {
    const waiting = db.select({ status: deployments.status }).from(deployments).where(inArray(deployments.id, d.waitFor)).all();
    if (waiting.some((w) => !isFinal(w.status))) return;
  }

  const svc = loadService(db, d.serviceId);
  const spec = readSpec(svc.spec);
  const targets = db
    .select({ nodeId: servicePlacements.nodeId })
    .from(servicePlacements)
    .where(eq(servicePlacements.serviceId, svc.id))
    .all()
    .map((p) => p.nodeId)
    // A move with volumes rolls out only on the new node; the old one keeps its stopped copy meanwhile.
    .filter((id) => !(d.trigger === "move" && id === d.movedFromNodeId && dataVolumes(db, svc.id).length > 0));
  if (targets.length === 0) return void finish(s, d, "failed", "The service is not placed on any node.");
  // Without a network only on agents that run it so: an older one would put it on the project network.
  const runNetwork = readRunSettings(d.runSettings ?? runSettingsOf(spec), spec).network;
  const tooOld = runNetwork === "none" ? nodesWithoutIsolation(db, s.deps.agents, targets) : [];
  if (tooOld.length > 0)
    return void finish(
      s,
      d,
      "failed",
      `${svc.name} runs without a network, and the agent on ${tooOld.join(", ")} cannot run a container without one yet (it would join the project network). Update the node, then deploy again.`,
    );

  const now = new Date();
  const build = d.imageRef === null && needsBuild(spec);
  const base = save(s, d.id, {
    startedAt: now,
    phaseStartedAt: now,
    targetNodeIds: targets,
    runSettings: (d.runSettings ?? runSettingsOf(spec)) as unknown as Record<string, unknown>,
    // A rollback or a move to another project also gets the GIT_SHA its image was built with; builds get
    // theirs once the commit is known.
    envSealed: d.envSealed ?? withReusedCommit(s.deps, reusedImageOf(d), sealDeploymentEnv(s.deps, svc.id)),
    steps: d.steps.length > 0 ? d.steps : initialSteps(build),
  });

  if (!build) {
    if (base.imageRef === null) {
      if (spec.source.type !== "image")
        return void finish(s, base, "failed", "Set a source first: a repository, an image or a Dockerfile.");
      try {
        assertImageAllowed(spec.source.image);
      } catch (error) {
        return void finish(s, base, "failed", error instanceof Error ? error.message : String(error));
      }
      save(s, d.id, { imageRef: spec.source.image });
    }
    return rollout(s, load(s, d.id) as DeploymentRow);
  }

  // The image is pushed to the panel registry on the panel's node: no point building while it is gone.
  const registryNode = db.select({ id: nodes.id, name: nodes.name }).from(nodes).where(eq(nodes.isPanelNode, true)).get();
  if (!registryNode)
    return void finish(s, base, "failed", "No node runs the panel's image registry yet, so built images have nowhere to go.");
  if (!s.deps.agents.isOnline(registryNode.id)) {
    return void finish(
      s,
      base,
      "failed",
      `The panel's image registry is on ${registryNode.name}, which is offline. Try again when it is back.`,
    );
  }

  let buildNode: { id: string; name: string };
  try {
    buildNode = pickBuildNode(s.deps, spec, targets);
  } catch (error) {
    return void finish(s, base, "failed", error instanceof OpError ? error.message : "No node can build.");
  }
  // Queued until the node's agent starts it: with every slot of its Builds at once taken it waits there.
  const buildRow = db
    .insert(builds)
    .values({
      deploymentId: d.id,
      nodeId: buildNode.id,
      builder: spec.source.type === "inline" ? "dockerfile" : spec.build.builder,
      status: "queued",
      startedAt: null,
      createdAt: now,
    })
    .returning()
    .get();
  // Recorded before the source is fetched, so a deploy whose clone fails still says which branch it tried.
  const branch = d.branch ?? sourceBranch(spec.source);
  let current = save(s, d.id, {
    status: "building",
    builtOnNodeId: buildNode.id,
    branch,
    steps: setStep(setStep(base.steps, "clone", "running", { nodeId: buildNode.id, detail: "Fetching source" }), "build", "pending", {
      nodeId: buildNode.id,
    }),
  });
  publishDeploymentChange(s.deps, d.serviceId, d.id);
  log(s, current, "clone", `Building on ${buildNode.name}.`);

  let resolved: Awaited<ReturnType<typeof resolveBuild>>;
  try {
    resolved = await resolveBuild(s.deps, {
      service: svc,
      spec,
      buildId: buildRow.id,
      generation: d.generation,
      commitSha: d.commitSha,
      uploadId: d.uploadId,
    });
  } catch (error) {
    db.update(builds)
      .set({ status: "failed", finishedAt: new Date(), error: messageOf(error) })
      .where(eq(builds.id, buildRow.id))
      .run();
    return void finish(s, load(s, d.id) as DeploymentRow, "failed", `Could not fetch the source: ${messageOf(error)}`);
  }
  current = save(s, d.id, {
    imageRef: resolved.request.imageReference,
    // What the push said wins; the source lookup fills the gaps (manual deploys).
    commitSha: resolved.commit?.sha ?? d.commitSha,
    commitMessage: d.commitMessage ?? resolved.commit?.message ?? null,
    commitAuthor: d.commitAuthor ?? resolved.commit?.author ?? null,
    branch: d.branch ?? resolved.commit?.branch ?? branch,
    steps: setStep(load(s, d.id)?.steps ?? current.steps, "clone", "running", { detail: resolved.cloneDetail }),
  });
  // GIT_SHA for the containers: the exact commit the node checks out, when the panel knows it in full
  // (the node reports it too, recordSourceInfo).
  if (resolved.request.source?.source.case === "git") recordBuiltCommit(s.deps, d.id, resolved.request.source.source.value.commit);
  log(s, current, "clone", `Source: ${resolved.cloneDetail}. Builder: ${resolved.builderLabel}.`);
  // The commit and branch reach the deploy list and the service now (the log's tick only updates its own window).
  publishDeploymentChange(s.deps, d.serviceId, d.id);

  if (resolved.request.source?.source.case === "uploadId") {
    try {
      await uploadContext(s, buildNode.id, d.uploadId as string);
    } catch (error) {
      db.update(builds)
        .set({ status: "failed", finishedAt: new Date(), error: messageOf(error) })
        .where(eq(builds.id, buildRow.id))
        .run();
      return void finish(
        s,
        load(s, d.id) as DeploymentRow,
        "failed",
        `Could not send the archive to ${buildNode.name}: ${messageOf(error)}`,
      );
    }
  }

  let stream: AgentStream<"build">;
  try {
    // Its place in the node's queue (builds/slots.ts queueOrder), set before any progress can arrive.
    db.update(builds).set({ handedOverAt: new Date() }).where(eq(builds.id, buildRow.id)).run();
    // It went ahead of the builds sent to the node before it that are not there yet: they are one more behind now.
    const behind = db
      .select({ id: builds.id })
      .from(builds)
      .where(and(eq(builds.nodeId, buildNode.id), eq(builds.status, "queued"), isNull(builds.handedOverAt)))
      .get();
    if (behind) publishBuildQueue(s.deps, buildNode.id);
    stream = s.deps.agents.open(buildNode.id, "build", resolved.request);
  } catch (error) {
    db.update(builds)
      .set({ status: "failed", finishedAt: new Date(), error: messageOf(error) })
      .where(eq(builds.id, buildRow.id))
      .run();
    return void finish(s, load(s, d.id) as DeploymentRow, "failed", `${buildNode.name} could not start the build: ${messageOf(error)}`);
  }
  s.streams.set(buildRow.id, stream);
  void readBuildStream(s, d.id, d.serviceId, buildRow.id, buildNode, stream);
}

/** Sends an uploaded archive to the build node before the build starts. */
async function uploadContext(s: EngineState, nodeId: string, uploadId: string): Promise<void> {
  const upload = s.deps.db.select().from(sourceUploads).where(eq(sourceUploads.id, uploadId)).get();
  if (!upload) throw new Error("the uploaded archive is gone");
  const raw = s.deps.agents.openRaw(
    nodeId,
    "uploadBuildContext",
    create(UploadBuildContextRequestSchema, { uploadId, sizeBytes: BigInt(upload.sizeBytes), sha256: upload.sha256 }),
  );
  const file = await openFile(join(s.deps.config.dataDir, "uploads", `${uploadId}.tar.gz`), "r");
  try {
    const buffer = new Uint8Array(256 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      await raw.writer.write(buffer.slice(0, bytesRead));
    }
    raw.writer.end();
  } finally {
    await file.close();
  }
  await raw.response;
}

async function readBuildStream(
  s: EngineState,
  deploymentId: string,
  serviceId: string,
  buildId: string,
  node: { id: string; name: string },
  stream: AgentStream<"build">,
): Promise<void> {
  const lines = new LineSplitter();
  const flush = (text: string[]) => {
    if (text.length > 0) appendLog(s.deps, serviceId, deploymentId, "build", text);
  };
  try {
    for await (const message of stream) {
      if (message.output.case === "log") flush(lines.push(message.output.value));
      else if (message.output.case === "progress") {
        flush(lines.flush());
        recordBuildProgress(s, node.id, message.output.value);
      } else if (message.output.case === "sourceInfo") {
        recordSourceInfo(s, deploymentId, message.output.value);
      }
    }
    flush(lines.flush());
    await stream.done;
  } catch (error) {
    flush(lines.flush());
    const build = s.deps.db.select().from(builds).where(eq(builds.id, buildId)).get();
    if (build && (build.status === "running" || build.status === "queued")) {
      const offline = error instanceof OpError && error.details?.reason === "offline";
      if (offline) {
        // The node keeps building; its durable result arrives when it is back.
        appendLog(s.deps, serviceId, deploymentId, "build", [`Lost the connection to ${node.name}; waiting for its build result.`]);
      } else {
        s.deps.db
          .update(builds)
          .set({ status: "failed", finishedAt: new Date(), error: messageOf(error) })
          .where(eq(builds.id, buildId))
          .run();
        appendLog(s.deps, serviceId, deploymentId, "build", [messageOf(error)], true);
      }
    }
  } finally {
    s.streams.delete(buildId);
    kick(s, deploymentId);
  }
}

/**
 * Applies a BuildProgress (from the stream, an event or the durable report)
 * to the build row, the deployment's steps and its log. Idempotent: a final
 * state is never overwritten, and a progress line already in the log (the
 * same stage and message of the same run of the build) is not logged again.
 */
export function recordBuildProgress(s: Pick<EngineState, "deps">, nodeId: string, progress: BuildProgress): string | null {
  const { db } = s.deps;
  const build = db.select().from(builds).where(eq(builds.id, progress.buildId)).get();
  if (!build || build.nodeId !== nodeId) return null;
  const d = db.select().from(deployments).where(eq(deployments.id, build.deploymentId)).get();
  if (!d) return null;
  const finished = build.status === "succeeded" || build.status === "failed" || build.status === "cancelled";
  if (finished) return d.id;

  const now = new Date();
  let steps = d.steps;
  const patch: Partial<typeof deployments.$inferInsert> = {};
  // The agent's duration runs from its Build call, so it holds the wait for a slot too.
  const agentMs = progress.duration ? Number(progress.duration.seconds) * 1000 + Math.floor(progress.duration.nanos / 1e6) : null;
  // Any stage after the slot (agents of every supported version send FETCHING_SOURCE right after it):
  // the build runs from now. QUEUED keeps it queued, whatever its message says.
  const start =
    progress.stage === BuildStage.FETCHING_SOURCE || progress.stage === BuildStage.BUILDING || progress.stage === BuildStage.PUSHING;
  let queueMoved = false;
  if (start && build.status === "queued") {
    db.update(builds).set({ status: "running", startedAt: now }).where(eq(builds.id, build.id)).run();
    // The clone step's time leaves out the wait between the hand-over and the slot.
    if (build.handedOverAt) steps = delayStart(steps, "clone", now.getTime() - build.handedOverAt.getTime(), now.getTime());
    queueMoved = true;
  }
  switch (progress.stage) {
    case BuildStage.FETCHING_SOURCE:
      // A re-attached stream replays the build's stages from its start: a clone already done keeps its time.
      if (steps.find((st) => st.key === "clone")?.status !== "ok") steps = setStep(steps, "clone", "running");
      break;
    case BuildStage.BUILDING:
      steps = setStep(setStep(steps, "clone", "ok"), "build", "running", { detail: `${labelOf(build.builder)} build running` });
      break;
    case BuildStage.PUSHING:
      steps = setStep(setStep(steps, "clone", "ok"), "build", "running", { detail: "Pushing the image to the panel registry" });
      break;
    case BuildStage.SUCCEEDED: {
      // From the real start; a start the panel never saw (its progress was lost) takes the agent's duration.
      const ms = build.startedAt ? now.getTime() - build.startedAt.getTime() : agentMs;
      const took = ms === null ? "" : ` in ${Math.max(0, Math.round(ms / 1000))}s`;
      steps = setStep(setStep(steps, "clone", "ok"), "build", "ok", {
        detail: `${labelOf(build.builder)} on ${nodeNameOf(s, nodeId)}${took}`,
      });
      patch.imageDigest = progress.imageDigest || null;
      Object.assign(patch, recordResultCommit(s, d, progress.commit));
      db.update(builds)
        .set({ status: "succeeded", finishedAt: now, startedAt: startedAtOf(build, agentMs, now) })
        .where(eq(builds.id, build.id))
        .run();
      queueMoved = true;
      break;
    }
    case BuildStage.FAILED:
    case BuildStage.CANCELLED: {
      const cancelled = progress.stage === BuildStage.CANCELLED;
      const failedStep = steps.find((st) => st.key === "clone")?.status === "ok" ? "build" : "clone";
      steps = setStep(steps, failedStep, cancelled ? "skipped" : "failed", {
        detail: progress.message || (cancelled ? "Cancelled" : "Build failed"),
      });
      db.update(builds)
        .set({
          status: cancelled ? "cancelled" : "failed",
          finishedAt: now,
          // A build stopped while it waited never started.
          startedAt: build.status === "queued" && cancelled ? null : startedAtOf(build, agentMs, now),
          error: progress.message || null,
        })
        .where(eq(builds.id, build.id))
        .run();
      queueMoved = true;
      break;
    }
    default:
      break;
  }
  db.update(deployments)
    .set({ ...patch, steps })
    .where(eq(deployments.id, d.id))
    .run();
  // The agent sends every stage on the build's stream and as an event, and a re-attached stream replays them
  // from the start: each line is logged once, whichever comes first, also after a panel restart. Once per run:
  // an agent that restarted runs the build again from the start under the same id, with another run id.
  // Agents before 0.2.15 send none: once per build.
  const line = `${progress.stage}:${progress.message.slice(0, maxLineLength)}`;
  const key = progress.runId ? `${progress.runId.slice(0, maxRunIdLength)}:${line}` : line;
  if (progress.message && progress.stage !== BuildStage.SUCCEEDED && !build.progressLogged.includes(key)) {
    // The line and the note that it was logged commit together; tabs hear of the line once both are in.
    const written = db.transaction((tx) => {
      tx.update(builds)
        .set({ progressLogged: [...build.progressLogged, key].slice(-maxProgressLogged) })
        .where(eq(builds.id, build.id))
        .run();
      return writeLog(
        s.deps,
        d.id,
        progress.stage === BuildStage.FETCHING_SOURCE || progress.stage === BuildStage.QUEUED ? "clone" : "build",
        [progress.message],
        progress.stage === BuildStage.FAILED,
      );
    });
    publishLog(s.deps, d.serviceId, d.id, written);
  }
  publishDeploymentChange(s.deps, d.serviceId, d.id);
  // The builds behind it on the node moved up (or one of them now has the free slot).
  if (queueMoved) publishBuildQueue(s.deps, build.nodeId);
  return d.id;
}

/**
 * The commit a successful build result names (BuildProgress.commit, agents
 * from 0.2.14), for when BuildSourceInfo was lost with the stream: a node
 * that reconnected, or a panel restart whose replay dropped the start of a
 * long log. Seals GIT_SHA while the deployment still builds, and returns
 * the deployment's commit when it has none yet.
 */
function recordResultCommit(s: Pick<EngineState, "deps">, d: DeploymentRow, commit: string): Partial<typeof deployments.$inferInsert> {
  if (!commit) return {};
  recordBuiltCommit(s.deps, d.id, commit);
  return d.commitSha ? {} : { commitSha: commit };
}

/**
 * startedAt of a build that ends: the start the panel saw, else (its progress
 * was lost, only the durable result came) the agent's duration back from
 * now, never before the dispatch.
 */
function startedAtOf(build: typeof builds.$inferSelect, agentMs: number | null, now: Date): Date {
  if (build.startedAt) return build.startedAt;
  if (agentMs === null) return now;
  return new Date(Math.max(build.createdAt.getTime(), now.getTime() - agentMs));
}

/** Moves the start of a running step later by ms (never past now), so its time leaves out a wait. */
function delayStart(steps: readonly DeployStep[], key: DeployStep["key"], ms: number, now: number): DeployStep[] {
  return steps.map((st) =>
    st.key === key && st.status === "running" && st.durationMs !== null && st.durationMs < 0 && ms > 0
      ? { ...st, durationMs: Math.max(st.durationMs - ms, -now) }
      : st,
  );
}

function labelOf(builder: string): string {
  return builder === "railpack" ? "Railpack" : builder === "nixpacks" ? "Nixpacks" : "Dockerfile";
}

function nodeNameOf(s: Pick<EngineState, "deps">, nodeId: string): string {
  return s.deps.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get()?.name ?? "removed node";
}

async function checkBuild(s: EngineState, d: DeploymentRow): Promise<void> {
  const build = s.deps.db.select().from(builds).where(eq(builds.deploymentId, d.id)).orderBy(desc(builds.createdAt)).get();
  if (!build) return void finish(s, d, "failed", "The build record is missing.");
  if (build.status === "succeeded") return rollout(s, d);
  if (build.status === "failed") {
    const reason = build.error ?? "";
    return void finish(
      s,
      d,
      "failed",
      /^the build failed/i.test(reason) ? reason : reason ? `The build failed: ${reason}` : "The build failed.",
    );
  }
  if (build.status === "cancelled") return void finish(s, d, "cancelled", "The build was cancelled.");
  // After a panel restart the build keeps running on its node: ask for it again to follow its output.
  if (build.nodeId && !s.streams.has(build.id) && !s.reattached.has(build.id) && s.deps.agents.supports(build.nodeId, "build")) {
    s.reattached.add(build.id);
    await reattachBuild(s, d, build.id, build.nodeId);
  }
  const timedOut = buildTimeout(s, build);
  if (timedOut) {
    s.deps.db.update(builds).set({ status: "failed", finishedAt: new Date(), error: "timed out" }).where(eq(builds.id, build.id)).run();
    if (build.nodeId && s.deps.agents.supports(build.nodeId, "cancelBuild")) {
      void s.deps.agents.call(build.nodeId, "cancelBuild", { buildId: build.id }).catch(() => undefined);
    }
    return void finish(s, d, "failed", timedOut);
  }
}

/**
 * Why a build in flight timed out, or null. A running build has
 * buildTimeoutMs from its real start. A queued one waits as long as the
 * builds ahead of it on its node run, each with its own timeout; it fails
 * once nothing started or ended on that node for buildTimeoutMs, which
 * means the node lost it (its agent restarted, say), and in any case
 * queuedBuildTimeoutMs after its dispatch, for a node that lost it but
 * keeps building others.
 */
function buildTimeout(s: EngineState, build: typeof builds.$inferSelect): string | null {
  const now = Date.now();
  const minutes = buildTimeoutMs / 60_000;
  if (build.status === "running") {
    const started = (build.startedAt ?? build.createdAt).getTime();
    return now - started > buildTimeoutMs ? `The build did not finish within ${minutes} minutes.` : null;
  }
  const node = build.nodeId ? nodeName(s, build.nodeId) : "its node";
  if (now - build.createdAt.getTime() > queuedBuildTimeoutMs) {
    return `The build never started: it waited ${queuedBuildTimeoutMs / 3_600_000} hours for a build slot on ${node}.`;
  }
  let moved = build.createdAt.getTime();
  if (build.nodeId) {
    const last = s.deps.db
      .select({ started: max(builds.startedAt), finished: max(builds.finishedAt) })
      .from(builds)
      .where(eq(builds.nodeId, build.nodeId))
      .get();
    moved = Math.max(moved, last?.started?.getTime() ?? 0, last?.finished?.getTime() ?? 0);
  }
  if (now - moved <= buildTimeoutMs) return null;
  return `The build never started: no build started or finished on ${node} for ${minutes} minutes while it waited for a build slot.`;
}

/** Calling Build again with the same build id re-attaches to a running build and replays its output. */
async function reattachBuild(s: EngineState, d: DeploymentRow, buildId: string, nodeId: string): Promise<void> {
  try {
    const svc = loadService(s.deps.db, d.serviceId);
    const resolved = await resolveBuild(s.deps, {
      service: svc,
      spec: readSpec(svc.spec),
      buildId,
      generation: d.generation,
      commitSha: d.commitSha,
      uploadId: d.uploadId,
    });
    // One the runner never handed over (the panel stopped while it fetched the source) joins the node's queue now.
    // One it did keeps its place: the agent re-attaches to the build it still has.
    s.deps.db
      .update(builds)
      .set({ handedOverAt: new Date() })
      .where(and(eq(builds.id, buildId), isNull(builds.handedOverAt)))
      .run();
    const stream = s.deps.agents.open(nodeId, "build", resolved.request);
    s.streams.set(buildId, stream);
    log(s, d, "build", "Following the build again after a panel restart.");
    void readBuildStream(s, d.id, d.serviceId, buildId, { id: nodeId, name: nodeName(s, nodeId) }, stream);
  } catch (error) {
    // Not fatal: the durable result still arrives when the build ends.
    s.deps.logger.warn({ err: error, deploymentId: d.id }, "could not re-attach to the build");
  }
}

/** The fetched commit, for deploys that asked for a branch. */
function recordSourceInfo(
  s: Pick<EngineState, "deps">,
  deploymentId: string,
  info: { commit: string; subject: string; author: string },
): void {
  const d = s.deps.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
  if (!d || !info.commit) return;
  s.deps.db
    .update(deployments)
    .set({
      commitSha: d.commitSha ?? info.commit,
      commitMessage: d.commitMessage ?? (info.subject || null),
      commitAuthor: d.commitAuthor ?? (info.author || null),
    })
    .where(eq(deployments.id, deploymentId))
    .run();
  // The commit the node checked out, for GIT_SHA: also when the panel asked for a branch.
  recordBuiltCommit(s.deps, deploymentId, info.commit);
  if (!d.commitSha || !d.commitMessage || !d.commitAuthor) publishDeploymentChange(s.deps, d.serviceId, deploymentId);
}

/** Points the service at this deployment and lets the agents roll it out. */
async function rollout(s: EngineState, d: DeploymentRow): Promise<void> {
  const { db } = s.deps;
  const svc = loadService(db, d.serviceId);
  const now = new Date();
  const results = Object.fromEntries(d.targetNodeIds.map((id) => [id, { status: "pending" as const, message: "", digest: null }]));
  const names = d.targetNodeIds.map((id) => nodeName(s, id));
  const steps = setStep(d.steps, "ship", "running", { nodeId: d.targetNodeIds[0] ?? null, detail: `Shipping to ${names.join(", ")}` });
  let movedDomains = 0;
  let applied: PortMove | null = null;
  const current = db.transaction((tx) => {
    tx.update(services).set({ targetDeploymentId: d.id, generation: d.generation, stopped: false }).where(eq(services.id, svc.id)).run();
    // services.usePort: the domains, the IP:port access and the tunnel go to the new port with the new
    // containers, in the same desired state.
    const usePort = d.portMove && !d.portMove.applied ? d.portMove : null;
    if (usePort) movedDomains += movePointed(tx, svc.id, usePort);
    // A main port changed by hand since the live version (services.update): what still points at the
    // live version's port follows this deployment's (once: a move already applied is not redone).
    const follow = d.portMove?.applied ? null : followLivePort(tx, svc, d);
    if (follow) movedDomains += movePointed(tx, svc.id, follow);
    applied = usePort
      ? { ...usePort, applied: true, ...(follow ? { follow: followOf(follow) } : {}) }
      : follow
        ? { ...follow, applied: true, keepPort: true }
        : null;
    return tx
      .update(deployments)
      .set({
        status: "deploying",
        phaseStartedAt: now,
        nodeResults: results,
        steps,
        ...(applied ? { portMove: applied } : {}),
      })
      .where(eq(deployments.id, d.id))
      .returning()
      .get();
  });
  log(s, current, "ship", `Rolling out generation ${d.generation} on ${names.join(", ")}.`);
  const move = applied as PortMove | null;
  if (move?.keepPort) {
    log(s, current, "ship", `The service's port is ${move.toPort} now; the live version listens on ${move.fromPort}.`);
  }
  const access = move
    ? accessText({
        exposureIds: [...(move.exposureIds ?? []), ...(move.follow?.exposureIds ?? [])],
        tunnel: move.tunnel || move.follow?.tunnel,
      })
    : "";
  if ((movedDomains > 0 || access) && move) {
    if (movedDomains > 0) {
      log(
        s,
        current,
        "ship",
        `${movedDomains === 1 ? "Its domain moves" : `${movedDomains} domains move`} to port ${move.toPort} with it.`,
      );
    }
    if (access) log(s, current, "ship", `${access} move${access.includes(" and ") ? "" : "s"} to port ${move.toPort} with it.`);
    s.deps.live.publish(`service:${svc.id}`, {
      type: "invalidate",
      ops: ["domains.list", "exposures.get", "env.references", "tunnels.get"],
    });
  }
  s.deps.agents.desired.markDirty({ serviceId: svc.id });
  publishDeploymentChange(s.deps, svc.id, d.id);

  // Cron services have no long-running container to health check: accepted is done.
  if (svc.kind === "cron") {
    await s.deps.agents.desired.settled();
    const done = load(s, d.id);
    if (done && done.status === "deploying") {
      const ok = Object.fromEntries(done.targetNodeIds.map((id) => [id, { status: "ok" as const, message: "", digest: null }]));
      save(s, d.id, { nodeResults: ok });
    }
  }
  return checkRollout(s, load(s, d.id) as DeploymentRow);
}

/**
 * Applies a DeployProgress to the deployment whose generation it names.
 * Returns the deployment id to kick, or null.
 */
export function recordDeployProgress(s: Pick<EngineState, "deps">, nodeId: string, progress: DeployProgress): string | null {
  const { db } = s.deps;
  const d = db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, progress.serviceId),
        eq(deployments.generation, Number(progress.generation)),
        eq(deployments.status, "deploying"),
      ),
    )
    .get();
  if (!d) {
    if (progress.stage === DeployStage.FAILED) recordLateFailure(s, nodeId, progress);
    return null;
  }
  if (!(nodeId in d.nodeResults)) return null;
  let steps = d.steps;
  const results = { ...d.nodeResults };
  const name = nodeNameOf(s, nodeId);
  const reported = reportedHealth(progress);
  // Any word from the node is progress: the rollout watchdog (checkRollout) counts from the latest.
  results[nodeId] = { ...(results[nodeId] as DeployNodeResult), ...reported, progressAt: Date.now() };
  switch (progress.stage) {
    case DeployStage.PULLING:
      steps = setStep(steps, "ship", "running", { detail: `Pulling on ${name}` });
      break;
    case DeployStage.STARTING:
    case DeployStage.HEALTH_CHECKING:
      steps = setStep(setStep(steps, "ship", "ok"), "health", "running", {
        nodeId,
        detail: progress.message || "Waiting for the health check",
      });
      break;
    case DeployStage.SWITCHING_ROUTE:
    case DeployStage.VERIFYING:
    case DeployStage.STOPPING_OLD:
      steps = setStep(setStep(setStep(steps, "ship", "ok"), "health", "ok"), "switch", "running", {
        nodeId,
        detail: progress.message || "Switching traffic",
      });
      break;
    case DeployStage.SUCCEEDED:
      results[nodeId] = { ...results[nodeId], status: "ok", message: progress.message, digest: results[nodeId]?.digest ?? null };
      break;
    case DeployStage.FAILED: {
      // The reason alone; the new container's output (and, before 0.2.16, the end of the message) apart.
      const { reason, extra } = reportedFailure(progress);
      results[nodeId] = {
        ...results[nodeId],
        ...extra,
        status: "failed",
        message: reason || `The new version did not start on ${name}.`,
        digest: null,
      };
      break;
    }
    default:
      break;
  }
  db.update(deployments).set({ steps, nodeResults: results }).where(eq(deployments.id, d.id)).run();
  // A failure is logged once, by finish() (checkRollout runs on the kick this returns), under the step
  // that was running; its output never goes into the log, which holds Seylo's own lines.
  if (progress.message && progress.stage !== DeployStage.FAILED) {
    const step = progress.stage === DeployStage.PULLING ? "ship" : progress.stage <= DeployStage.HEALTH_CHECKING ? "health" : "switch";
    appendLog(s.deps, d.serviceId, d.id, step, [`${name}: ${progress.message}`]);
  }
  publishDeploymentChange(s.deps, d.serviceId, d.id);
  return d.id;
}

/**
 * A node's FAILED DeployProgress that came after its state report: on a
 * first deploy (nothing live) the node reports the service FAILED in a
 * state delta right after it queues the event, and when the delta wins,
 * checkRollout (resultsFromState) has already failed the deployment from
 * the state's message. The event still carries what the state does not:
 * the new container's last output and the ports it listens on, which the
 * deploy dialog shows and Use port needs. Merged into the node's result of
 * the failed deployment of that generation, once.
 */
function recordLateFailure(s: Pick<EngineState, "deps">, nodeId: string, progress: DeployProgress): void {
  const { db } = s.deps;
  const d = db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, progress.serviceId),
        eq(deployments.generation, Number(progress.generation)),
        eq(deployments.status, "failed"),
      ),
    )
    .get();
  const current = d?.nodeResults[nodeId];
  if (!d || !current || current.lastOutput || current.notListening) return;
  const { reason, extra } = reportedFailure(progress);
  if (!extra.lastOutput && !extra.notListening) return;
  const result: DeployNodeResult = {
    ...current,
    ...extra,
    status: "failed",
    message: current.status === "failed" && current.message ? current.message : reason || current.message,
    digest: null,
  };
  db.update(deployments)
    .set({ nodeResults: { ...d.nodeResults, [nodeId]: result } })
    .where(eq(deployments.id, d.id))
    .run();
  publishDeploymentChange(s.deps, d.serviceId, d.id);
}

/**
 * A node refused the spec of a deploying generation: that node's
 * result fails with the agent's reason and the deploy_failed alert goes out
 * now, instead of the rollout waiting for the health timeout. The node keeps
 * running its last valid spec. Returns the deployment id to kick, or null.
 */
export function recordRefusedSpec(s: Pick<EngineState, "deps">, nodeId: string, refusal: RefusedSpec): string | null {
  const { db } = s.deps;
  const d = db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, refusal.serviceId),
        eq(deployments.generation, Number(refusal.generation)),
        eq(deployments.status, "deploying"),
      ),
    )
    .get();
  if (d?.nodeResults[nodeId]?.status !== "pending") return null;
  const name = nodeNameOf(s, nodeId);
  const reason = (refusal.message || "no reason given").replace(/[.\s]+$/, "");
  const message = `The node refused the new settings: ${reason}.`;
  db.update(deployments)
    .set({ nodeResults: { ...d.nodeResults, [nodeId]: { status: "failed", message, digest: null } } })
    .where(eq(deployments.id, d.id))
    .run();
  appendLog(s.deps, d.serviceId, d.id, "ship", [`${name}: ${message}`], true);
  publishDeploymentChange(s.deps, d.serviceId, d.id);
  const service = serviceSubject(db, d.serviceId);
  if (service) {
    // The key the alerts module uses for an agent's DeployProgress FAILED, so one failure alerts once.
    s.deps.alerts.raise({
      event: "deploy_failed",
      key: `deploy-failed:${d.serviceId}:${d.generation}:${nodeId}`,
      title: `${service.label} failed to deploy`,
      message: `${name}: ${message} The previous version stayed live.`,
      serviceId: d.serviceId,
      projectId: service.projectId,
      nodeId,
    });
  }
  return d.id;
}

/** Fills pending node results from the nodes' reported state (covers lost events). */
function resultsFromState(s: EngineState, d: DeploymentRow): DeploymentRow["nodeResults"] {
  const results = { ...d.nodeResults };
  for (const { nodeId, status } of s.deps.agents.state.serviceStatuses(d.serviceId)) {
    const current = results[nodeId];
    if (current?.status !== "pending") continue;
    if (Number(status.generation) !== d.generation) continue;
    const mine = status.instances.filter((i) => Number(i.generation) === d.generation);
    const healthy =
      status.phase === ServicePhase.RUNNING &&
      mine.length > 0 &&
      mine.every((i) => i.state === InstanceState.RUNNING && i.health !== HealthState.UNHEALTHY && i.health !== HealthState.STARTING);
    if (healthy) results[nodeId] = { ...current, status: "ok", message: "", digest: mine[0]?.imageDigest || null };
    else if (status.phase === ServicePhase.FAILED)
      // The node's reason as its DeployProgress says it (the event may come after: recordLateFailure).
      results[nodeId] = {
        ...current,
        status: "failed",
        message: stateFailureReason(status.message) || "The new version failed.",
        digest: null,
      };
  }
  return results;
}

async function checkRollout(s: EngineState, d: DeploymentRow): Promise<void> {
  const results = resultsFromState(s, d);
  if (JSON.stringify(results) !== JSON.stringify(d.nodeResults)) d = save(s, d.id, { nodeResults: results });
  const entries = Object.entries(results);
  const failed = entries.find(([, r]) => r.status === "failed");
  if (failed) {
    const [nodeId, r] = failed;
    return void finish(s, d, "failed", `${nodeName(s, nodeId)}: ${sentence(r.message)} The previous version stayed live.`, {
      alert: false,
    });
  }
  if (entries.length > 0 && entries.every(([, r]) => r.status === "ok")) return succeed(s, d);
  const pending = entries.filter(([, r]) => r.status === "pending").map(([id]) => id);

  // A node whose desired state no longer holds the service never rolls it out: fail now, not after the timeout.
  const placed = new Set(
    s.deps.db
      .select({ nodeId: servicePlacements.nodeId })
      .from(servicePlacements)
      .where(eq(servicePlacements.serviceId, d.serviceId))
      .all()
      .map((p) => p.nodeId),
  );
  const gone = pending.filter((id) => !placed.has(id));
  if (gone.length > 0) {
    const now = [...placed].map((id) => nodeName(s, id));
    return void finish(
      s,
      d,
      "failed",
      `${gone.map((id) => nodeName(s, id)).join(", ")} no longer ${gone.length === 1 ? "runs" : "run"} this service: its nodes changed after this deploy started, so nothing rolls it out there. ` +
        (now.length > 0 ? `Deploy again to roll it out on ${now.join(", ")}.` : "Place it on a node and deploy again."),
    );
  }

  const settings = d.runSettings as { deploy?: { healthTimeoutSeconds?: number } } | null;
  // A node gated on the image's HEALTHCHECK may wait past the setting for its start period: wait as long as it says.
  const healthMs = Math.max((settings?.deploy?.healthTimeoutSeconds ?? 300) * 1000, reportedWaitMs(d.nodeResults));
  const started = (d.phaseStartedAt ?? d.createdAt).getTime();
  const now = Date.now();
  // The watchdog: a node that said nothing about the rollout (no DeployProgress) for longer than the
  // health timeout and a margin is not rolling it out. Each stage it reports restarts the count.
  const quietMs = healthMs + rolloutGraceMs;
  const quiet = pending.filter((id) => now - (results[id]?.progressAt ?? started) > quietMs);
  if (quiet.length > 0) {
    const offline = quiet.filter((id) => !s.deps.agents.isOnline(id));
    return void finish(
      s,
      d,
      "failed",
      `No progress from ${quiet.map((id) => nodeName(s, id)).join(", ")} for ${minutesText(quietMs)}` +
        (offline.length > 0 ? ` (${offline.map((id) => nodeName(s, id)).join(", ")} ${offline.length === 1 ? "is" : "are"} offline)` : "") +
        ". The previous version stayed live.",
    );
  }
  // However it progresses, a rollout ends: one stage after another can each take nearly the whole wait.
  const capMs = rolloutStages * quietMs;
  if (now - started > capMs) {
    return void finish(
      s,
      d,
      "failed",
      `${pending.map((id) => nodeName(s, id)).join(", ")} did not report the new version healthy within ${minutesText(capMs)}. The previous version stayed live.`,
    );
  }
}

function minutesText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** The digest a node runs for this generation, from its state report (image sources: what the tag pulled). */
/**
 * The live deployment of an image pulled by tag can finish before the
 * node's status carries the image's digest. Record it in nodeResults when
 * it arrives (not in imageDigest, which is part of the spec and would roll
 * the service again), so a rollback runs the same bytes.
 */
export function fillReportedDigest(deps: Deps, serviceId: string): void {
  const d = deps.db
    .select()
    .from(deployments)
    .where(and(eq(deployments.serviceId, serviceId), eq(deployments.status, "live"), isNull(deployments.imageDigest)))
    .get();
  if (!d || Object.values(d.nodeResults).some((r) => r.digest)) return;
  const results = { ...d.nodeResults };
  let changed = false;
  for (const { nodeId, status } of deps.agents.state.serviceStatuses(serviceId)) {
    const instance = status.instances.find((i) => Number(i.generation) === d.generation && i.imageDigest);
    const current = results[nodeId];
    if (instance && current) {
      results[nodeId] = { ...current, digest: instance.imageDigest };
      changed = true;
    }
  }
  if (changed) deps.db.update(deployments).set({ nodeResults: results }).where(eq(deployments.id, d.id)).run();
}

function succeed(s: EngineState, d: DeploymentRow): void {
  const { db } = s.deps;
  const now = new Date();
  // imageDigest stays as deployed (it is part of the spec); a digest the
  // node reported for an image pulled by tag lives in nodeResults.
  const digest = d.imageDigest;
  let steps = d.steps;
  const names = d.targetNodeIds.map((id) => nodeName(s, id)).join(", ");
  const done = { ship: `Running on ${names}`, health: "Healthy", switch: "Traffic switched" } as const;
  for (const key of ["ship", "health", "switch"] as const) steps = setStep(steps, key, "ok", { detail: done[key] });
  let movedAccess = 0;
  db.transaction((tx) => {
    tx.update(deployments)
      .set({ status: "superseded" })
      .where(and(eq(deployments.serviceId, d.serviceId), eq(deployments.status, "live"), ne(deployments.id, d.id)))
      .run();
    tx.update(deployments).set({ status: "live", finishedAt: now, steps, imageDigest: digest }).where(eq(deployments.id, d.id)).run();
    tx.update(services).set({ liveDeploymentId: d.id }).where(eq(services.id, d.serviceId)).run();
    // A move is done once the new node serves: the old copy goes, and its IP:port access follows to the new node.
    if (d.trigger === "move" && d.movedFromNodeId) {
      tx.delete(servicePlacements)
        .where(and(eq(servicePlacements.serviceId, d.serviceId), eq(servicePlacements.nodeId, d.movedFromNodeId)))
        .run();
      const left = tx
        .select({ nodeId: servicePlacements.nodeId })
        .from(servicePlacements)
        .where(eq(servicePlacements.serviceId, d.serviceId))
        .all();
      if (left.length === 1 && left[0]) movedAccess = moveAccessToNode(tx, d.serviceId, d.movedFromNodeId, left[0].nodeId);
    }
  });
  if (d.trigger === "move" && d.movedFromNodeId) {
    s.deps.agents.desired.markDirty({ nodeId: d.movedFromNodeId });
    s.deps.agents.desired.markDirty({ serviceId: d.serviceId });
    // The address of its IP:port access changed: its screens and the project's references read it again.
    s.deps.live.publish(`service:${d.serviceId}`, { type: "invalidate", ops: ["databases.get", "databases.connection", "exposures.get"] });
    const projectId = db.select({ projectId: services.projectId }).from(services).where(eq(services.id, d.serviceId)).get()?.projectId;
    if (projectId) s.deps.live.publish(`project:${projectId}`, { type: "invalidate", ops: ["env.references", "env.analyze"] });
  }
  s.deps.jobs.enqueue(registryGcJobType, { serviceId: d.serviceId }, { dedupeKey: `registry-gc:${d.serviceId}` });
  const finalLine = d.projectMove
    ? "The service runs on its new project's network."
    : d.trigger === "move"
      ? "The service runs on its new node."
      : "The new version is live.";
  appendLog(s.deps, d.serviceId, d.id, "switch", [finalLine]);
  if (movedAccess > 0) appendLog(s.deps, d.serviceId, d.id, "switch", ["Its IP:port access moved with it, to the new node's address."]);
  publishDeploymentChange(s.deps, d.serviceId, d.id);
  // A first deployment gave the service's domains their routes: the ones whose certificate waits are checked now.
  checkWaitingDomains(s.deps, d.serviceId);
  kickNext(s, d.serviceId);
}

/**
 * Ends a deployment that did not go live. The service's target goes back
 * to the live deployment (or to nothing), so agents keep or restore the
 * old version.
 */
export function finish(
  s: Pick<EngineState, "deps"> & Partial<EngineState>,
  d: DeploymentRow,
  outcome: "failed" | "cancelled",
  message: string,
  options: { alert?: boolean } = {},
): void {
  const { db } = s.deps;
  const now = new Date();
  let reverted = false;
  let projectBack: string | null = null;
  let portBack: PortMove | null = null;
  // Its build's node: a build that ends here (cancelled, timed out, failed) lets the ones queued behind it move up.
  const lastBuild = db
    .select({ id: builds.id, nodeId: builds.nodeId })
    .from(builds)
    .where(eq(builds.deploymentId, d.id))
    .orderBy(desc(builds.createdAt))
    .get();
  db.transaction((tx) => {
    // Read here: rollout() may have applied it since d was loaded.
    const move = tx.select({ portMove: deployments.portMove }).from(deployments).where(eq(deployments.id, d.id)).get()?.portMove;
    if (move) {
      restorePortMove(tx, d.serviceId, move);
      portBack = move;
      reverted = true;
    }
    tx.update(deployments)
      .set({
        status: outcome,
        finishedAt: now,
        error: outcome === "failed" ? message : null,
        steps: closeSteps(d.steps, outcome, now.getTime()),
      })
      .where(eq(deployments.id, d.id))
      .run();
    tx.update(builds)
      .set({ status: outcome === "failed" ? "failed" : "cancelled", finishedAt: now })
      .where(and(eq(builds.deploymentId, d.id), inArray(builds.status, ["queued", "running"])))
      .run();
    const svc = tx.select().from(services).where(eq(services.id, d.serviceId)).get();
    if (svc && svc.targetDeploymentId === d.id) {
      const live = svc.liveDeploymentId ? tx.select().from(deployments).where(eq(deployments.id, svc.liveDeploymentId)).get() : undefined;
      tx.update(services)
        .set({ targetDeploymentId: live?.id ?? null, generation: live?.generation ?? svc.generation })
        .where(eq(services.id, svc.id))
        .run();
      reverted = true;
    }
    if (d.trigger === "move" && d.movedFromNodeId) {
      restoreMove(tx, d);
      reverted = true;
    }
    if (d.projectMove) {
      projectBack = restoreProjectMove(tx, d);
      reverted = true;
    }
  });
  appendLog(s.deps, d.serviceId, d.id, lastStep(d), [message], outcome === "failed");
  const back = portBack as PortMove | null;
  if (back) {
    // What moved with the port goes back with it: "The service's port, its domains and its IP:port access are back on 80".
    const lines = portBackLines(back);
    if (lines.length > 0) appendLog(s.deps, d.serviceId, d.id, lastStep(d), lines);
    publishService(s.deps, d.serviceId);
  }
  if (d.projectMove) {
    const back = projectBack === d.projectMove.fromProjectId;
    appendLog(s.deps, d.serviceId, d.id, lastStep(d), [
      back
        ? "The service went back to its old project, with the grants the move removed."
        : "The service could not go back to its old project (removed, or a service there took its name); it stays in the new one.",
    ]);
    for (const projectId of [d.projectMove.fromProjectId, d.projectMove.toProjectId]) {
      s.deps.live.publish(`project:${projectId}`, { type: "invalidate", ops: ["services.list", "projects.get", "env.references"] });
    }
    s.deps.live.publish("panel", { type: "invalidate", ops: ["projects.list"] });
    for (const g of d.projectMove.removedGrants) s.deps.live.recheck({ userId: g.userId });
  }
  if (reverted) s.deps.agents.desired.markDirty({ serviceId: d.serviceId });
  if (reverted && d.trigger === "move") for (const nodeId of d.targetNodeIds) s.deps.agents.desired.markDirty({ nodeId });
  publishDeploymentChange(s.deps, d.serviceId, d.id);
  if (lastBuild) publishBuildQueue(s.deps, lastBuild.nodeId);
  // Failures the panel itself saw (no builder, source, timeouts); the alerts module covers what agents report.
  if (outcome === "failed" && options.alert !== false) {
    const service = serviceSubject(s.deps.db, d.serviceId);
    if (service && (d.status === "queued" || d.status === "building")) {
      // Before anything shipped it is a build failure. The key matches the one the alerts module
      // uses for the agent's BuildProgress FAILED, so a build the agent also reports alerts once.
      const build = s.deps.db
        .select({ id: builds.id })
        .from(builds)
        .where(eq(builds.deploymentId, d.id))
        .orderBy(desc(builds.createdAt))
        .get();
      s.deps.alerts.raise({
        event: "build_failed",
        key: build ? `build-failed:${build.id}` : `build-failed:deployment:${d.id}`,
        title: `${service.label} failed to build`,
        message,
        serviceId: d.serviceId,
        projectId: service.projectId,
      });
    } else if (service) {
      s.deps.alerts.raise({
        event: "deploy_failed",
        key: `deploy-failed:${d.serviceId}:${d.generation}:panel`,
        title: `${service.label} failed to deploy`,
        message,
        serviceId: d.serviceId,
        projectId: service.projectId,
      });
    }
  }
  if (s.chains) kickNext(s as EngineState, d.serviceId);
}

/**
 * A services.usePort deployment that did not go live: the service's first
 * port goes back to the old one (unless changed since) and, once rollout()
 * moved them, so do its domains, so the live version keeps serving where it
 * listens and the next deploy finds the settings it runs with. A port
 * changed by hand (keepPort) stays as it was set: only what moved goes
 * back, and the next deploy's rollout moves it again.
 */
function restorePortMove(tx: Pick<Deps["db"], "select" | "insert" | "update" | "delete">, serviceId: string, move: PortMove): void {
  const svc = tx.select({ spec: services.spec }).from(services).where(eq(services.id, serviceId)).get();
  if (svc && !move.keepPort) {
    const spec = readSpec(svc.spec);
    if (spec.ports.find((p) => p.protocol !== "udp")?.containerPort === move.toPort) {
      writeSpec(tx, serviceId, { ...spec, ports: withFirstPort(spec.ports, move.fromPort) });
    }
  }
  if (move.applied) movePointed(tx, serviceId, { ...move, fromPort: move.toPort, toPort: move.fromPort });
  if (move.applied && move.follow) movePointed(tx, serviceId, { ...move.follow, fromPort: move.toPort, toPort: move.follow.fromPort });
}

/**
 * What still points at the live version's port when this deployment
 * listens on another one because the service's main port was changed by
 * hand since (services.update; Use port records its own PortMove): it
 * moves with the new containers. Null when nothing does.
 */
function followLivePort(
  tx: Pick<Deps["db"], "select">,
  svc: ServiceRow,
  d: DeploymentRow,
): { fromPort: number; toPort: number; domainIds: string[]; exposureIds: string[]; tunnel: boolean } | null {
  if (svc.kind !== "app" || svc.parentId !== null || svc.id === panelServiceId || svc.liveDeploymentId === d.id) return null;
  const live = livePortsOf(tx, svc);
  if (!live) return null;
  const change = mainPortChange(live, readRunSettings(d.runSettings, readSpec(svc.spec)).ports);
  if (!change) return null;
  const pointed = pointedAt(tx, svc.id, change.fromPort);
  return pointsAny(pointed) ? { ...change, ...pointed } : null;
}

function followOf(f: { fromPort: number; domainIds: string[]; exposureIds: string[]; tunnel: boolean }): PortFollow {
  return { fromPort: f.fromPort, domainIds: f.domainIds, exposureIds: f.exposureIds, tunnel: f.tunnel };
}

/**
 * What a failed deploy's PortMove put back, for its log: "The service's
 * port, its domains and its IP:port access are back on 80, where the live
 * version listens." A port set by hand stays, so it is not named.
 */
export function portBackLines(back: PortMove): string[] {
  const moved = (m: { domainIds: string[]; exposureIds?: string[]; tunnel?: boolean }) =>
    [
      m.domainIds.length > 0 ? "its domains" : "",
      (m.exposureIds?.length ?? 0) > 0 ? "its IP:port access" : "",
      m.tunnel ? "its Cloudflare tunnel" : "",
    ].filter(Boolean);
  const sentence = (parts: string[], port: number, live: boolean) => {
    const what = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
    const text = `${what} ${parts.length === 1 && parts[0] !== "its domains" ? "is" : "are"} back on ${port}${live ? ", where the live version listens" : ""}.`;
    return text.charAt(0).toUpperCase() + text.slice(1);
  };
  const follow = back.applied && back.follow ? moved(back.follow) : [];
  const own = [...(back.keepPort ? [] : ["The service's port"]), ...(back.applied ? moved(back) : [])];
  // Use port and a port set by hand before it, both from the live version's port: one line.
  if (back.follow && back.follow.fromPort === back.fromPort) own.push(...follow.filter((p) => !own.includes(p)));
  const lines = own.length > 0 ? [sentence(own, back.fromPort, !back.follow || back.follow.fromPort === back.fromPort)] : [];
  if (back.follow && back.follow.fromPort !== back.fromPort && follow.length > 0) lines.push(sentence(follow, back.follow.fromPort, true));
  return lines;
}

/** The service and its Domains tab changed (a port move went back): open screens refetch. */
function publishService(deps: Pick<Deps, "live">, serviceId: string): void {
  deps.live.publish(`service:${serviceId}`, {
    type: "invalidate",
    ops: ["services.get", "domains.list", "exposures.get", "env.references", "tunnels.get"],
  });
}

/** A failed move leaves the service on (or puts it back on) the node it came from. */
function restoreMove(tx: Pick<Deps["db"], "select" | "insert" | "update" | "delete">, d: DeploymentRow): void {
  const from = d.movedFromNodeId as string;
  const placements = tx.select().from(servicePlacements).where(eq(servicePlacements.serviceId, d.serviceId)).all();
  const replicas = placements.find((p) => p.nodeId === from)?.replicas ?? placements[0]?.replicas ?? 1;
  tx.delete(servicePlacements).where(eq(servicePlacements.serviceId, d.serviceId)).run();
  tx.insert(servicePlacements).values({ serviceId: d.serviceId, nodeId: from, replicas }).run();
  tx.update(services).set({ stopped: false }).where(eq(services.id, d.serviceId)).run();
  tx.update(deployments).set({ moveCopying: false }).where(eq(deployments.id, d.id)).run();
}

function lastStep(d: DeploymentRow): DeployStep["key"] {
  const running = d.steps.find((st) => st.status === "running");
  if (running) return running.key;
  return d.status === "deploying" ? "health" : d.status === "building" ? "build" : "clone";
}

function kickNext(s: EngineState, serviceId: string): void {
  // Deployments of other services waiting for one of this service's deployments.
  for (const w of s.deps.db
    .select({ id: deployments.id, waitFor: deployments.waitFor })
    .from(deployments)
    .where(eq(deployments.status, "queued"))
    .all()) {
    if (w.waitFor.length > 0) kick(s, w.id);
  }
  const next = s.deps.db
    .select({ id: deployments.id })
    .from(deployments)
    .where(and(eq(deployments.serviceId, serviceId), eq(deployments.status, "queued")))
    .orderBy(asc(deployments.createdAt), asc(deployments.id))
    .get();
  if (next) kick(s, next.id);
}

/**
 * Stops a deployment that has not finished. A move to another node that
 * copies its volumes is stopped by its job when one runs it here
 * (services/move-runs.ts): the job closes the copy first and then ends it
 * as cancelled; a move with volumes whose copy is done and that starts on
 * the new node is refused (CONFLICT, reason moveStarting).
 */
export async function cancelDeployment(deps: Deps, d: DeploymentRow, actor: string | null): Promise<void> {
  const engine = engines.get(deps.db);
  const message = actor ? `Cancelled by ${actor}.` : "Cancelled.";
  if (isNodeMove(d)) {
    assertMoveCancellable(deps.db, d);
    const stopping = d.moveCopying ? cancelMoveRun(deps.db, d.id, message) : null;
    if (stopping) return stopping;
  }
  if (d.status === "building") {
    const build = deps.db
      .select()
      .from(builds)
      .where(and(eq(builds.deploymentId, d.id), inArray(builds.status, ["queued", "running"])))
      .get();
    if (build?.nodeId && deps.agents.supports(build.nodeId, "cancelBuild")) {
      await deps.agents.call(build.nodeId, "cancelBuild", { buildId: build.id }).catch(() => undefined);
    }
    if (build) engine?.streams.get(build.id)?.cancel();
  }
  finish(engine ?? { deps }, d, "cancelled", message);
}

/** Next generation for a service: above everything it ever ran or tried. */
export function nextGeneration(deps: Pick<Deps, "db">, serviceId: string): number {
  const svc = deps.db.select({ generation: services.generation }).from(services).where(eq(services.id, serviceId)).get();
  const top = deps.db
    .select({ g: max(deployments.generation) })
    .from(deployments)
    .where(eq(deployments.serviceId, serviceId))
    .get();
  return Math.max(svc?.generation ?? 0, top?.g ?? 0) + 1;
}

/** Ids of deployments that have not finished, oldest first (recovery after a restart). */
export function unfinishedDeployments(deps: Pick<Deps, "db">): string[] {
  return deps.db
    .select({ id: deployments.id })
    .from(deployments)
    .where(inArray(deployments.status, ["queued", "building", "deploying"]))
    .orderBy(asc(deployments.createdAt))
    .all()
    .map((r) => r.id);
}

function messageOf(error: unknown): string {
  return error instanceof OpError ? error.message : error instanceof Error ? error.message : String(error);
}
