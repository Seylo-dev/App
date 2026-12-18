// Cloning a service (services.clone) and showing what a clone would get
// (services.clonePreview).
//
// A clone is a new service row with the source's settings: source, build,
// container, ports, health check, crash policy, resources, notes, and the
// main domain's access rules on a new automatic domain. What the caller
// cannot read stays behind: the .env and file mounts need env.view on the
// source, a database's logins and data need databases.credentials, other
// volume data needs files.read. Writing them into the clone needs what
// writing them there always needs: env.edit in the target project (and
// files.write for file mounts). The copied .env names the clone where it
// named the source itself (impact.ts renameSelf). A repository source keeps
// the source's Deploy on push unless the caller says otherwise; while it is
// on, a source read through the connected GitHub account or a provider
// connection gets the clone its own repository webhook (connectCloneHook).
// Domains (unique per host), deploy history, deploy triggers, cron jobs,
// backups, alerts and exposed ports are never copied. The clone starts
// stopped and never deployed; a stopped, never-deployed service is still
// sent to its node (services/desired.ts) so copied data is kept.
//
// Data copies run as a job: stop the source when asked (always for
// databases), pipe each volume ExportVolume -> ImportVolume through the
// panel (move.ts relayVolume), start the source again. The clone cannot
// deploy, and a stopped source cannot start, until the copy ended
// (copies.ts). A push the clone's Deploy on push gets meanwhile is held
// back and deploys the head of its branch once the copy is done
// (settleHeldPushes).

import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "@seylo/env-analyzer";
import { github as githubOps, gitProviders as gitProviderOps, OpError, services as serviceOps } from "@seylo/ops";
import type { Static } from "@sinclair/typebox";
import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { userOf } from "../../auth/principal";
import type { PanelDb } from "../../db/client";
import {
  type DomainMiddlewares,
  domains,
  gitProviders,
  nodes,
  projects,
  serviceBoxes,
  serviceCopies,
  serviceDatabases,
  servicePlacements,
  serviceSecrets,
  services,
  sourceUploads,
  volumes,
  webhookDeliveries,
} from "../../db/schema";
import type { Deps } from "../../deps";
import { defineJob } from "../../jobs/queue";
import { implement, type OpContext } from "../../ops/implement";
import { assertEngineRunsOn } from "../databases/capability";
import { generatePassword } from "../databases/engines";
import { findDatabase, retiredExposedPasswordSecret } from "../databases/info";
import { queuePushDeploy } from "../deployments/queue";
import { appPort } from "../domains/lookup";
import { primaryDomain } from "../domains/rows";
import { buildEnvGraph } from "../env/graph";
import { checkEnvReferences } from "../env/ops";
import { readServiceEnv } from "../env/store";
import { openFirstRun } from "../exposures/logic";
import { assertGitSourceTarget, gitCaller } from "../git/targets";
import { accountForSource } from "../github/account";
import { ensureRepoHook } from "../github/repo-hooks";
import { ensureHook } from "../gitProviders/hooks";
import { activeMove, assertNoTransfer, copyRunning, heldPushMessage, toDataCopy } from "./copies";
import { withoutCredentials } from "./git-url";
import { ownReferenceEffects, plantedMessage, plantedReferences, projectEnvOf, type ReferenceEffect, renameSelf } from "./impact";
import { assertNode, writeSpec } from "./insert";
import { relayVolume, waitStopped } from "./move";
import { requireTargetProject } from "./move-project";
import { publishService } from "./ops";
import { materializeService, portableSpecOf } from "./portable";
import { loadService, nameKey, nodeNames, type ServiceRow, toDetail } from "./rows";
import { assertSourceAllowed } from "./source-guard";
import { readSpec, type ServiceSpecJson } from "./spec";

export const cloneDataJobType = "services.cloneData";

type CloneDataBlock = Static<typeof serviceOps.CloneDataBlock>;
type AutoDomainBlock = "noWildcardDomain" | "noPort" | "noNetwork" | "permission" | "taken";

const nameMax = 40;

/** "<name>-copy", then "<name>-copy-2" and on, cut to fit 40 characters; the first free one in the project. */
export function cloneName(taken: (name: string) => boolean, base: string): string {
  for (let i = 1; i < 1000; i++) {
    const suffix = i === 1 ? "-copy" : `-copy-${i}`;
    const stem = base.slice(0, nameMax - suffix.length).replace(/-+$/, "");
    const candidate = `${stem}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
  throw new OpError("CONFLICT", "Pick a name for the clone.", { field: "name" });
}

function nameTaken(ctx: Pick<OpContext, "db">, projectId: string, name: string): boolean {
  return (
    ctx.db
      .select({ id: services.id })
      .from(services)
      .where(and(eq(services.projectId, projectId), eq(services.nameKey, nameKey(name))))
      .get() !== undefined
  );
}

function assertCloneable(svc: ServiceRow): void {
  if (svc.kind === "compose") {
    throw new OpError("CONFLICT", "Compose stacks are not cloned as a whole: clone their members one by one, or create the stack again.", {
      reason: "compose",
    });
  }
  if (svc.protected) throw new OpError("CONFLICT", `${svc.name} is protected and cannot be cloned.`, { reason: "protected" });
}

interface ClonePlan {
  source: ServiceRow;
  spec: ServiceSpecJson;
  projectId: string;
  nodeId: string;
  fromNodeId: string | null;
  replicas: number;
  name: string;
  isDatabase: boolean;
  /** The .env and file mounts come along: readable on the source and writable in the target project. */
  envCopied: boolean;
  /** The clone's .env: the source's with its own name changed to the clone's. */
  envText: string;
  env: "copied" | "hidden" | "noWrite" | "none";
  dataVolumes: (typeof volumes.$inferSelect)[];
  fileMounts: (typeof volumes.$inferSelect)[];
  dataBlock: CloneDataBlock | null;
  autoDomain: string | null;
  autoDomainBlock: AutoDomainBlock | null;
  middlewares: DomainMiddlewares | null;
  references: ReferenceEffect[];
  /** References in the target project already waiting for the clone's name (they would read its values). */
  planted: ReturnType<typeof plantedReferences>;
}

/** `row` without `keys`. */
function omitKeys<T extends object, K extends keyof T>(row: T, keys: readonly K[]): Omit<T, K> {
  const out = { ...row };
  for (const key of keys) delete out[key];
  return out;
}

function hasMiddlewares(m: DomainMiddlewares | null | undefined): m is DomainMiddlewares {
  return !!m && (!!m.basicAuth?.users.length || !!m.ipAllowList?.length || !!m.rateLimit || !!m.redirects?.length);
}

function planClone(ctx: OpContext, svc: ServiceRow, input: { projectId?: string; nodeId?: string; name?: string }): ClonePlan {
  assertCloneable(svc);
  const can = (action: `${string}.${string}`, type: "project" | "service", id: string) => ctx.access.can(action, { type, id });
  const projectId = input.projectId ?? svc.projectId;
  requireTargetProject(ctx, projectId);
  const placements = ctx.db
    .select()
    .from(servicePlacements)
    .where(eq(servicePlacements.serviceId, svc.id))
    .orderBy(asc(servicePlacements.createdAt))
    .all();
  const fromNodeId = placements[0]?.nodeId ?? null;
  const nodeId = input.nodeId ?? fromNodeId;
  if (!nodeId) throw new OpError("BAD_REQUEST", "Pick a node for the clone.", { field: "nodeId" });
  assertNode(ctx.db, nodeId);
  const isDatabase = findDatabase(ctx.db, svc.id) !== undefined;
  const to = projectEnvOf(buildEnvGraph(ctx, projectId));
  // A suggested name never lands on references someone left waiting for it.
  const name =
    input.name ?? cloneName((n) => nameTaken(ctx, projectId, n) || plantedReferences(to, n, svc.kind, svc.id).length > 0, svc.name);
  const planted = plantedReferences(to, name, svc.kind, svc.id);

  const spec = readSpec(svc.spec);
  const envReadable = can("env.view", "service", svc.id);
  const sourceEnv = readServiceEnv(ctx.db, ctx.secrets, svc.id).text;
  const all = ctx.db.select().from(volumes).where(eq(volumes.serviceId, svc.id)).orderBy(asc(volumes.name)).all();
  const dataVolumes = all.filter((v) => v.kind === "volume");
  const fileMounts = all.filter((v) => v.kind === "file");
  const hasEnv = parseEnv(sourceEnv).entries.length > 0 || fileMounts.length > 0;
  // services.create alone does not let anyone set a service's env or files in that project.
  const envWritable = can("env.edit", "project", projectId) && (fileMounts.length === 0 || can("files.write", "project", projectId));
  const envCopied = hasEnv && envReadable && envWritable;
  const own = envCopied ? renameSelf(sourceEnv, svc.name, name) : { text: "", renamed: [], kept: [] };

  let dataBlock: CloneDataBlock | null = null;
  if (dataVolumes.length === 0) dataBlock = "noVolumes";
  else if (isDatabase && !can("databases.credentials", "service", svc.id)) dataBlock = "databaseLogins";
  else if (!isDatabase && !can("files.read", "service", svc.id)) dataBlock = "files";
  else if (!fromNodeId || !ctx.agents.isOnline(fromNodeId) || !ctx.agents.isOnline(nodeId)) dataBlock = "offline";
  else if (!ctx.agents.supports(fromNodeId, "exportVolume") || !ctx.agents.supports(nodeId, "importVolume")) dataBlock = "agentTooOld";
  // A database stops for its copy, which is services.control on it.
  else if (isDatabase && !svc.stopped && !can("services.control", "service", svc.id)) dataBlock = "control";

  const node = ctx.db.select({ wildcard: nodes.wildcardDomain }).from(nodes).where(eq(nodes.id, nodeId)).get();
  const host = node?.wildcard ? `${name}.${node.wildcard}` : null;
  let autoDomainBlock: AutoDomainBlock | null = null;
  if (!host) autoDomainBlock = "noWildcardDomain";
  // A portless app built from a repository listens on its domains' port or 80 (its PORT): it gets one too.
  else if (appPort(ctx.db, svc) === null || isDatabase) autoDomainBlock = "noPort";
  // The clone keeps the source's network setting: without one, nothing could reach a domain.
  else if (spec.network === "none") autoDomainBlock = "noNetwork";
  else if (!can("domains.edit", "project", projectId)) autoDomainBlock = "permission";
  else if (ctx.db.select({ id: domains.id }).from(domains).where(eq(domains.host, host)).get()) autoDomainBlock = "taken";
  const primary = can("domains.view", "service", svc.id) ? primaryDomain(ctx.db, svc.id) : undefined;

  // What changes meaning in the copied .env: its own name (now the clone's), a value that is just
  // that name (now the source, or the target project's service of that name), and in another
  // project its references and host names.
  const sourceName = svc.name.toLowerCase();
  const sourceThere = projectId === svc.projectId || to.services.some((s) => s.name.toLowerCase() === sourceName);
  const references: ReferenceEffect[] = [
    ...own.renamed.map((r) => ({ ...r, effect: "renamed" as const })),
    ...own.kept.map((k) => ({ ...k, via: "hostname" as const, effect: sourceThere ? ("retargeted" as const) : ("unresolved" as const) })),
  ];
  if (projectId !== svc.projectId && envCopied) {
    const from = projectEnvOf(buildEnvGraph(ctx, svc.projectId));
    const self = from.services.find((s) => s.id === svc.id);
    if (self) references.push(...ownReferenceEffects({ ...self, parsed: parseEnv(own.text) }, from, to));
  }

  return {
    source: svc,
    spec,
    projectId,
    nodeId,
    fromNodeId,
    replicas: placements[0]?.replicas ?? 1,
    name,
    isDatabase,
    envCopied,
    envText: own.text,
    env: !hasEnv ? "none" : !envReadable ? "hidden" : !envWritable ? "noWrite" : "copied",
    dataVolumes,
    fileMounts,
    dataBlock,
    autoDomain: autoDomainBlock ? null : host,
    autoDomainBlock,
    middlewares: hasMiddlewares(primary?.middlewares) ? (primary?.middlewares ?? null) : null,
    references,
    planted,
  };
}

/** The owner's name when the source mounts this volume from another service (the clone gets its own). */
/** The service whose folder holds a volume of serviceId: itself, or the service it mounts it from. */
function folderOwner(db: PanelDb, serviceId: string, name: string): string {
  const row = db
    .select({ ownerServiceId: volumes.ownerServiceId })
    .from(volumes)
    .where(and(eq(volumes.serviceId, serviceId), eq(volumes.name, name), eq(volumes.kind, "volume")))
    .get();
  return row?.ownerServiceId ?? serviceId;
}

function sharedFrom(ctx: Pick<OpContext, "db">, v: typeof volumes.$inferSelect): string | null {
  if (!v.ownerServiceId || v.ownerServiceId === v.serviceId) return null;
  return ctx.db.select({ name: services.name }).from(services).where(eq(services.id, v.ownerServiceId)).get()?.name ?? null;
}

export const clonePreview = implement(serviceOps.clonePreview, (input, ctx) => {
  const plan = planClone(ctx, loadService(ctx.db, input.serviceId), input);
  return {
    name: plan.name,
    kind: plan.source.kind,
    projectId: plan.projectId,
    nodeId: plan.nodeId,
    env: plan.env,
    volumes: plan.dataVolumes.map((v) => ({ name: v.name, mountPath: v.mountPath, sharedFrom: sharedFrom(ctx, v) })),
    data: { available: plan.dataBlock === null, blockedBy: plan.dataBlock, alwaysStops: plan.isDatabase },
    autoDomain: plan.autoDomain,
    middlewares: plan.middlewares !== null && plan.autoDomain !== null,
    references: plan.references,
  };
});

const dataBlockErrors: Record<CloneDataBlock, [code: "FORBIDDEN" | "CONFLICT" | "UNAVAILABLE" | "NOT_IMPLEMENTED", message: string]> = {
  noVolumes: ["CONFLICT", "This service has no volumes to copy."],
  databaseLogins: ["FORBIDDEN", "Copying a database's data copies its logins too, which needs the databases.credentials permission."],
  files: ["FORBIDDEN", "Copying volume data needs the files.read permission on the service."],
  offline: ["UNAVAILABLE", "Both nodes must be online to copy data."],
  agentTooOld: ["NOT_IMPLEMENTED", "A node's agent is too old to copy volumes. Update the node."],
  control: ["FORBIDDEN", "A database stops while its data is copied, which needs the services.control permission on it."],
};

const autoDomainErrors: Record<AutoDomainBlock, [code: "CONFLICT" | "FORBIDDEN" | "BAD_REQUEST", message: string]> = {
  noWildcardDomain: ["CONFLICT", "The clone's node has no wildcard domain. Set one on the node first."],
  noPort: ["BAD_REQUEST", "Only services with a port get an automatic domain."],
  noNetwork: ["CONFLICT", "The service runs without a network, and so will its clone: nothing could reach a domain."],
  permission: ["FORBIDDEN", "Adding a domain needs the domains.edit permission in the target project."],
  taken: ["CONFLICT", "That automatic domain is already in use. Name the clone differently."],
};

type RepoSource = Extract<ServiceSpecJson["source"], { deployOnPush: boolean }>;

/** A source with a Deploy on push switch: GitHub, a git URL, GitLab, Gitea or Bitbucket. */
function isRepoSource(source: ServiceSpecJson["source"]): source is RepoSource {
  return source.type === "github" || source.type === "git" || source.type === "provider";
}

/**
 * What the clone's spec keeps: everything but its place in a stack, previews and a preview's identity.
 * A repository source keeps the source's Deploy on push unless `deployOnPush` says otherwise.
 */
export function cloneSpecOf(spec: ServiceSpecJson, deployOnPush?: boolean): ServiceSpecJson {
  const portable = portableSpecOf(spec, "clone");
  if (deployOnPush === undefined || !isRepoSource(portable.source)) return portable;
  return { ...portable, source: { ...portable.source, deployOnPush } };
}

/**
 * The clone's own repository webhook, as github.connectRepo and gitProviders.connectRepo make it, while
 * it deploys on push: deliveries to a webhook name one service, so the source's never reach the clone.
 * Pushes through the GitHub App reach every service of the repository. A refused webhook keeps its
 * reason on the row and the branch is polled; a failure here never fails the clone.
 */
async function connectCloneHook(ctx: OpContext, serviceId: string, source: ServiceSpecJson["source"]): Promise<void> {
  if (!isRepoSource(source) || !source.deployOnPush) return;
  try {
    if (source.type === "github" && source.installationId === null) {
      await ensureRepoHook(ctx, { serviceId, account: accountForSource(ctx.db, source.accountId), repo: source.repo });
      ctx.live.publish(`service:${serviceId}`, { type: "invalidate", ops: [githubOps.repoWebhook.id] });
    } else if (source.type === "provider") {
      const provider = ctx.db.select().from(gitProviders).where(eq(gitProviders.id, source.providerId)).get();
      if (!provider) return;
      // The address the caller reached the panel at only for people who manage connections (gitProviders hookOrigin).
      const origin = ctx.access.can("gitProviders.manage") ? (ctx.origin ?? null) : null;
      await ensureHook(ctx, { serviceId, provider, repo: source.repo, origin });
      ctx.live.publish(`service:${serviceId}`, { type: "invalidate", ops: [gitProviderOps.webhook.id] });
    }
  } catch (error) {
    ctx.logger.warn({ err: error, serviceId }, "creating the clone's repository webhook failed");
  }
}

/** The source's newest upload, so an upload app's clone can deploy the same archive. */
async function copyNewestUpload(deps: Deps, fromServiceId: string, toServiceId: string, userId: string | null): Promise<string | null> {
  const newest = deps.db
    .select()
    .from(sourceUploads)
    .where(eq(sourceUploads.serviceId, fromServiceId))
    .orderBy(desc(sourceUploads.createdAt))
    .get();
  if (!newest) return null;
  const row = deps.db
    .insert(sourceUploads)
    .values({ serviceId: toServiceId, fileName: newest.fileName, sizeBytes: newest.sizeBytes, sha256: newest.sha256, uploadedBy: userId })
    .returning()
    .get();
  const dir = join(deps.config.dataDir, "uploads");
  try {
    await mkdir(dir, { recursive: true });
    await copyFile(join(dir, `${newest.id}.tar.gz`), join(dir, `${row.id}.tar.gz`));
  } catch {
    deps.db.delete(sourceUploads).where(eq(sourceUploads.id, row.id)).run();
    return null;
  }
  return newest.fileName;
}

export const clone = implement(serviceOps.clone, async (input, ctx) => {
  const svc = loadService(ctx.db, input.serviceId);
  const plan = planClone(ctx, svc, input);
  assertEngineRunsOn(ctx.db, ctx.agents, svc.id, plan.nodeId, nodeNames(ctx.db, [plan.nodeId]).get(plan.nodeId), "nodeId");
  const data = input.data ?? "empty";
  if (data === "copy" && plan.dataBlock) {
    const [code, message] = dataBlockErrors[plan.dataBlock];
    throw new OpError(code, message, { reason: plan.dataBlock, field: "data" });
  }
  if (data === "copy" && plan.isDatabase && input.stopSource === false) {
    throw new OpError("BAD_REQUEST", "A database stops while its data is copied: its files are not a usable copy while it runs.", {
      field: "stopSource",
    });
  }
  if (input.autoDomain && plan.autoDomainBlock) {
    const [code, message] = autoDomainErrors[plan.autoDomainBlock];
    throw new OpError(code, message, { reason: plan.autoDomainBlock, field: "autoDomain" });
  }
  if (plan.planted.length > 0) {
    const project = ctx.db.select({ name: projects.name }).from(projects).where(eq(projects.id, plan.projectId)).get()?.name ?? "";
    throw new OpError("CONFLICT", plantedMessage(ctx, plan.planted, project, "Pick another name."), {
      reason: "references",
      field: "name",
    });
  }
  const stopsSource = data === "copy" && (plan.isDatabase || input.stopSource !== false);
  if (stopsSource && !svc.stopped && !ctx.access.can("services.control", { type: "service", id: svc.id })) {
    throw new OpError(
      "FORBIDDEN",
      `Copying while ${svc.name} is stopped needs the services.control permission on it. Copy without stopping it, or ask someone who can.`,
      { action: "services.control", field: "stopSource" },
    );
  }
  if (data === "copy") {
    // Two copies from one source would start it again under each other.
    const busy = ctx.db
      .select({ id: serviceCopies.id })
      .from(serviceCopies)
      .where(
        and(eq(serviceCopies.sourceServiceId, svc.id), inArray(serviceCopies.status, [...copyRunning]), isNotNull(serviceCopies.serviceId)),
      )
      .get();
    if (busy)
      throw new OpError("CONFLICT", `${svc.name}'s data is already being copied. Wait until that copy ends.`, { reason: "copying" });
    // The move deletes the old node's data, the folder this copy would read, once the new node serves.
    if (activeMove(ctx.db, svc.id))
      throw new OpError("CONFLICT", `${svc.name} is moving to another node. Clone its data once the move ends.`, { reason: "moving" });
    // An export may hold it stopped and start it again at its end; an import has not filled it yet.
    assertNoTransfer(ctx.db, svc.id);
  }
  const spec = cloneSpecOf(plan.spec, input.deployOnPush);
  assertSourceAllowed(ctx, plan.projectId, spec.source);
  await assertGitSourceTarget(ctx.db, plan.projectId, spec.source, gitCaller(ctx));
  if (spec.stack) await assertGitSourceTarget(ctx.db, plan.projectId, spec.stack.source, gitCaller(ctx), "source");
  // The copied .env resolves in the target project: the same rule as saving it there.
  if (plan.envCopied && plan.envText.trim()) checkEnvReferences(ctx, plan.projectId, [plan.name], plan.envText);

  const user = userOf(ctx.principal);
  const copyLogins = plan.isDatabase && data === "copy";
  const middlewares = input.autoDomain && plan.middlewares ? structuredClone(plan.middlewares) : null;
  const created = ctx.db.transaction((tx) => {
    const database = tx.select().from(serviceDatabases).where(eq(serviceDatabases.serviceId, svc.id)).get();
    const box = tx.select().from(serviceBoxes).where(eq(serviceBoxes.serviceId, svc.id)).get();
    const made = materializeService(ctx, tx, {
      projectId: plan.projectId,
      name: plan.name,
      kind: svc.kind,
      nodeId: plan.nodeId,
      replicas: plan.replicas,
      spec,
      templateSlug: svc.templateSlug,
      notes: svc.notes,
      createdBy: user?.id ?? null,
      volumes: plan.dataVolumes.map((v) => ({ name: v.name, mountPath: v.mountPath, readOnly: v.readOnly })),
      fileMounts: plan.envCopied
        ? plan.fileMounts.map((f) => ({
            name: f.name,
            mountPath: f.mountPath,
            readOnly: f.readOnly,
            content: f.contentSealed ? ctx.secrets.open(f.contentSealed, "volume.file") : null,
          }))
        : [],
      env: plan.envCopied ? plan.envText : null,
      database: database
        ? {
            // The separate exposed user of a database from before 0.2.9 lives on in copied data, so the
            // clone's agent retires it there too; an empty data folder never had it.
            facts: {
              ...omitKeys(database, ["serviceId", "createdAt"]),
              tlsHostname: null,
              exposedUser: copyLogins ? database.exposedUser : "",
            },
            // A copied data folder only opens with the source's logins; an empty one gets new ones.
            secrets: tx
              .select()
              .from(serviceSecrets)
              .where(eq(serviceSecrets.serviceId, svc.id))
              .all()
              .filter((secret) => secret.name !== retiredExposedPasswordSecret)
              .map((secret) => ({
                name: secret.name,
                value: (copyLogins ? ctx.secrets.open(secret.valueSealed, "service.secret") : null) ?? generatePassword(),
              })),
          }
        : null,
      // A token in an older Box's URL stays with that Box.
      box: box ? { repository: box.repository ? withoutCredentials(box.repository) : null, idleMinutes: box.idleMinutes } : null,
      domains:
        input.autoDomain && plan.autoDomain
          ? [
              {
                host: plan.autoDomain,
                pathPrefix: "/",
                targetPort: appPort(ctx.db, svc) ?? 80,
                https: "acme",
                auto: true,
                dnsStatus: "ok",
                dnsCheckedAt: new Date(),
                certStatus: "pending",
                isPrimary: true,
                middlewares: middlewares ?? {},
              },
            ]
          : [],
    });
    const id = made.id;
    const domain = made.domains[0]?.host ?? null;
    const copy =
      data === "copy" && plan.fromNodeId
        ? tx
            .insert(serviceCopies)
            .values({
              serviceId: id,
              sourceServiceId: svc.id,
              sourceName: svc.name,
              fromNodeId: plan.fromNodeId,
              toNodeId: plan.nodeId,
              stopSource: stopsSource,
              volumes: plan.dataVolumes.map((v) => v.name),
              createdBy: user?.id ?? null,
            })
            .returning()
            .get()
        : null;
    return { id, domain, copy };
  });

  // The archive is the source's code (and whatever files came with it): reading files of the source.
  if (plan.spec.source.type === "upload" && ctx.access.can("files.read", { type: "service", id: svc.id })) {
    const fileName = await copyNewestUpload(ctx, svc.id, created.id, user?.id ?? null);
    if (fileName)
      writeSpec(ctx.db, created.id, { ...readSpec(loadService(ctx.db, created.id).spec), source: { type: "upload", fileName } });
  }
  // Like a new app: reachable on IP:port until it has a domain.
  if (svc.kind === "app" && spec.ports.length > 0 && !created.domain) openFirstRun(ctx.db, created.id);
  // The target node keeps the clone (stopped) so copied data is never swept as an orphan.
  ctx.agents.desired.markDirty({ serviceId: created.id });
  await connectCloneHook(ctx, created.id, spec.source);
  const row = loadService(ctx.db, created.id);
  publishService(ctx, row);
  ctx.live.publish(`project:${plan.projectId}`, { type: "invalidate", ops: ["env.references"] });
  if (created.copy) {
    ctx.jobs.enqueue(cloneDataJobType, { copyId: created.copy.id }, { maxAttempts: 1, dedupeKey: `clone-data:${created.copy.id}` });
  }
  ctx.auditDetails?.({
    cloneId: created.id,
    cloneName: plan.name,
    projectId: plan.projectId,
    nodeId: plan.nodeId,
    data,
    env: plan.env,
    ...(isRepoSource(spec.source) ? { deployOnPush: spec.source.deployOnPush } : {}),
  });
  return {
    service: toDetail(ctx.db, ctx.agents, row),
    copied: {
      env: plan.envCopied && plan.envText.trim() !== "",
      fileMounts: plan.envCopied && plan.fileMounts.length > 0,
      databaseLogins: copyLogins,
      middlewares: middlewares !== null && created.domain !== null,
      autoDomain: created.domain,
    },
    dataCopy: created.copy ? toDataCopy(created.copy) : null,
  };
});

/**
 * The pushes queuePushDeploy held back from the clone while its data was copied (failed deliveries
 * saying heldPushMessage), once the copy ended: a copy that is done deploys the head of the clone's
 * branch, as Deploy on push would have; one that failed deploys nothing into its half-copied
 * volumes, and neither does a clone whose Deploy on push was turned off meanwhile. The deliveries
 * say which. A failure here never fails the copy.
 */
function settleHeldPushes(deps: Deps, copyId: string): void {
  try {
    const copy = deps.db.select().from(serviceCopies).where(eq(serviceCopies.id, copyId)).get();
    if (!copy?.serviceId || copyRunning.some((s) => s === copy.status)) return;
    const cloneId = copy.serviceId;
    const held = deps.db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.serviceId, cloneId),
          eq(webhookDeliveries.outcome, "failed"),
          eq(webhookDeliveries.detail, heldPushMessage(copy.sourceName)),
        ),
      )
      .all()
      .map((d) => d.id);
    if (held.length === 0) return;
    const settle = (outcome: "deployed" | "ignored" | "failed", detail: string, deploymentId: string | null = null) => {
      deps.db.update(webhookDeliveries).set({ outcome, detail, deploymentId }).where(inArray(webhookDeliveries.id, held)).run();
    };
    if (copy.status !== "done") {
      settle("failed", `The data copy from ${copy.sourceName} failed, so this push was not deployed.`);
      return;
    }
    const svc = deps.db.select().from(services).where(eq(services.id, cloneId)).get();
    const source = svc ? readSpec(svc.spec).source : null;
    if (!source || !isRepoSource(source) || !source.deployOnPush) {
      settle("ignored", "Deploy on push was turned off while the data was copied.");
      return;
    }
    const queued = queuePushDeploy(deps, {
      serviceId: cloneId,
      actor: null,
      branch: source.branch,
      notes: [`A push arrived while the data was copied from ${copy.sourceName}: this deploys the head of ${source.branch}.`],
    });
    if (queued.kind === "queued")
      settle("deployed", `Held back while the data was copied; deploying the head of ${source.branch} now.`, queued.deployment.id);
    else settle("ignored", `A deploy was already queued; it builds the head of ${source.branch}.`, queued.deployment.id);
  } catch (error) {
    deps.logger.warn({ err: error, copyId }, "deploying the pushes held back by a clone's data copy failed");
  }
}

/** Copies the source's volumes into the clone; resumes after a panel restart (the job runs again). */
export const cloneDataJob = defineJob<{ copyId: string }>({
  type: cloneDataJobType,
  maxAttempts: 1,
  // Waits for the source to stop and the volumes to copy.
  lane: "slow",
  async run(payload, deps) {
    const load = () => deps.db.select().from(serviceCopies).where(eq(serviceCopies.id, payload.copyId)).get();
    const row = load();
    // Ended already (deleting the source ends it): only its held pushes are left to settle.
    if (!row || (row.status !== "queued" && row.status !== "copying")) return settleHeldPushes(deps, payload.copyId);
    const clone = row.serviceId ? deps.db.select().from(services).where(eq(services.id, row.serviceId)).get() : undefined;
    const source = row.sourceServiceId ? deps.db.select().from(services).where(eq(services.id, row.sourceServiceId)).get() : undefined;
    // Only while the copy has not ended: deleting the clone or the source
    // ends it (services/delete.ts), and a late "done" must not undo that.
    const save = (set: Partial<typeof serviceCopies.$inferInsert>) => {
      deps.db
        .update(serviceCopies)
        .set(set)
        .where(and(eq(serviceCopies.id, row.id), inArray(serviceCopies.status, [...copyRunning])))
        .run();
      if (clone) publishService(deps, clone);
    };
    const ended = () => !copyRunning.some((s) => s === load()?.status);
    const startSource = () => {
      if (!source || !load()?.sourceStopped) return;
      deps.db.transaction((tx) => {
        tx.update(services).set({ stopped: false }).where(eq(services.id, source.id)).run();
        tx.update(serviceCopies).set({ sourceStopped: false }).where(eq(serviceCopies.id, row.id)).run();
      });
      deps.agents.desired.markDirty({ serviceId: source.id });
      publishService(deps, source);
    };
    if (!clone) {
      save({ status: "failed", error: "The clone was deleted.", finishedAt: new Date() });
      return startSource();
    }
    if (!source) {
      save({ status: "failed", error: "The source service was deleted.", finishedAt: new Date() });
      return settleHeldPushes(deps, row.id);
    }
    save({ status: "copying", startedAt: row.startedAt ?? new Date(), error: null });
    try {
      if (row.stopSource && !source.stopped && !row.sourceStopped) {
        deps.db.transaction((tx) => {
          tx.update(services).set({ stopped: true }).where(eq(services.id, source.id)).run();
          tx.update(serviceCopies).set({ sourceStopped: true }).where(eq(serviceCopies.id, row.id)).run();
        });
        deps.agents.desired.markDirty({ serviceId: source.id });
        publishService(deps, source);
        await deps.agents.desired.settled();
      }
      if (row.stopSource && !(await waitStopped(deps, source.id, row.fromNodeId))) {
        throw new Error(`${source.name} did not stop in time, so its files were not copied.`);
      }
      let total = 0;
      for (const volume of row.volumes) {
        if (ended()) return;
        // A volume the source mounts from another service is read from that
        // service's folder, whatever the node's last desired state says.
        const from = folderOwner(deps.db, source.id, volume);
        total += await relayVolume(deps, { serviceId: from, volume, from: row.fromNodeId, to: row.toNodeId, toServiceId: clone.id });
        save({ bytesCopied: total });
      }
      save({ status: "done", bytesCopied: total, finishedAt: new Date() });
    } catch (error) {
      save({ status: "failed", error: error instanceof Error ? error.message : String(error), finishedAt: new Date() });
    } finally {
      startSource();
      settleHeldPushes(deps, row.id);
    }
  },
});
