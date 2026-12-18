// Volumes shared between standalone services (0.2.30): service B mounts a
// volume that service A owns (volumes row of B with owner_service_id = A
// and A's volume name), at its own mount path, optionally read only. On the
// node the folder stays services/<A>/volumes/<name>; the agent mounts it
// into B as it does for compose members sharing a volume
// (VolumeMount.owner_service_id), and its backups, Files and cleanup
// already follow the owner.
//
// The rules that keep the data safe:
//   - both are app or cron services of one project, each on exactly one
//     node, the same one (the folder exists on one node only);
//   - you can only mount an owner's own volume (no chains), and only with
//     services.update on the owner (B could read and change A's data);
//   - while B mounts it, A cannot drop that volume, be deleted, moved to
//     another node or project, and B cannot be moved either: every one of
//     those would leave B with an empty folder or orphan A's data. The
//     refusals name the other service and what to do first.
// Compose members keep sharing inside their stack as before (compose/apply.ts).

import { OpError, type services as serviceOps } from "@seylo/ops";
import type { Static } from "@sinclair/typebox";
import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import type { Access } from "../../auth/access";
import type { PanelDb } from "../../db/client";
import { servicePlacements, services, volumes } from "../../db/schema";
import { readSpec } from "./spec";

type VolumeInput = Static<typeof serviceOps.setVolumes.input>["volumes"][number];
type Choice = Static<typeof serviceOps.VolumeChoice>;

/** Kinds that may own or mount a shared volume. */
const sharingKinds: ReadonlySet<string> = new Set(["app", "cron"]);

interface ServiceRef {
  id: string;
  name: string;
}

/**
 * Services outside `ids` that mount a volume one of `ids` owns: the ones
 * deleting or moving those services would leave with an empty folder.
 */
export function borrowersOutside(db: PanelDb, ids: readonly string[]): { borrower: ServiceRef; owner: ServiceRef; volume: string }[] {
  if (ids.length === 0) return [];
  const rows = db
    .select({ borrowerId: volumes.serviceId, ownerId: volumes.ownerServiceId, volume: volumes.name })
    .from(volumes)
    .where(and(inArray(volumes.ownerServiceId, [...ids]), eq(volumes.kind, "volume")))
    .all()
    .filter((r) => r.ownerId !== null && !ids.includes(r.borrowerId));
  if (rows.length === 0) return [];
  const names = serviceNames(db, [...new Set(rows.flatMap((r) => [r.borrowerId, r.ownerId as string]))]);
  return rows.map((r) => ({
    borrower: { id: r.borrowerId, name: names.get(r.borrowerId) ?? r.borrowerId },
    owner: { id: r.ownerId as string, name: names.get(r.ownerId as string) ?? (r.ownerId as string) },
    volume: r.volume,
  }));
}

/** Volumes a standalone service mounts from another service. */
export function borrowedBy(db: PanelDb, serviceId: string): { owner: ServiceRef; volume: string }[] {
  const rows = db
    .select({ ownerId: volumes.ownerServiceId, volume: volumes.name })
    .from(volumes)
    .where(
      and(
        eq(volumes.serviceId, serviceId),
        eq(volumes.kind, "volume"),
        isNotNull(volumes.ownerServiceId),
        ne(volumes.ownerServiceId, serviceId),
      ),
    )
    .all();
  if (rows.length === 0) return [];
  const names = serviceNames(
    db,
    rows.map((r) => r.ownerId as string),
  );
  return rows.map((r) => ({
    owner: { id: r.ownerId as string, name: names.get(r.ownerId as string) ?? (r.ownerId as string) },
    volume: r.volume,
  }));
}

function serviceNames(db: PanelDb, ids: readonly string[]): Map<string, string> {
  if (ids.length === 0) return new Map();
  return new Map(
    db
      .select({ id: services.id, name: services.name })
      .from(services)
      .where(inArray(services.id, [...ids]))
      .all()
      .map((r) => [r.id, r.name]),
  );
}

function list(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * Refuses (CONFLICT, reason sharedVolume) deleting services while a service
 * outside them mounts one of their volumes: the folder would go with its
 * owner and the other service would start with an empty one on its next
 * deploy, without anyone being told.
 */
export function assertNotLent(db: PanelDb, ids: readonly string[], action: "delete" | "move"): void {
  const outside = borrowersOutside(db, ids);
  if (outside.length === 0) return;
  const first = outside[0] as (typeof outside)[number];
  const borrowers = [...new Set(outside.map((o) => o.borrower.name))];
  const what = action === "delete" ? `Deleting ${first.owner.name} would delete it` : `Moving ${first.owner.name} would leave it behind`;
  throw new OpError(
    "CONFLICT",
    `${list(borrowers)} ${borrowers.length > 1 ? "mount" : "mounts"} ${first.owner.name}'s volume ${first.volume}. ${what} under ${list(borrowers)}. Unmount it in ${list(borrowers)}'s Storage tab first.`,
    { reason: "sharedVolume", serviceId: first.borrower.id, volume: first.volume },
  );
}

/**
 * Why a service cannot change node or project while it shares a volume (as
 * owner or as the one that mounts it), or null. Shared volumes keep both
 * services on one node and in one project.
 */
export function sharedVolumeBlock(db: PanelDb, serviceId: string, action: "node" | "project"): string | null {
  const lent = borrowersOutside(db, [serviceId]);
  const borrowed = borrowedBy(db, serviceId);
  if (lent.length === 0 && borrowed.length === 0) return null;
  const where = action === "node" ? "one node" : "one project";
  if (lent.length > 0) {
    const first = lent[0] as (typeof lent)[number];
    const names = list([...new Set(lent.map((l) => l.borrower.name))]);
    return `${names} ${lent.length > 1 ? "mount" : "mounts"} ${first.owner.name}'s volume ${first.volume}, and services that share a volume stay on ${where}. Unmount it in ${names}'s Storage tab first.`;
  }
  const first = borrowed[0] as (typeof borrowed)[number];
  return `It mounts ${first.owner.name}'s volume ${first.volume}, and services that share a volume stay on ${where}. Unmount it in this service's Storage tab first.`;
}

/** sharedVolumeBlock as a refusal: CONFLICT, reason sharedVolume. */
export function assertNoSharedVolume(db: PanelDb, serviceId: string, action: "node" | "project"): void {
  const block = sharedVolumeBlock(db, serviceId, action);
  if (block) throw new OpError("CONFLICT", block, { reason: "sharedVolume" });
}

type ServiceRow = typeof services.$inferSelect;

function placementsOf(db: PanelDb, serviceId: string): string[] {
  return db
    .select({ nodeId: servicePlacements.nodeId })
    .from(servicePlacements)
    .where(eq(servicePlacements.serviceId, serviceId))
    .all()
    .map((p) => p.nodeId);
}

/** Why a service cannot share volumes as owner or borrower, or null (CONFLICT reason kind). */
function kindBlock(row: ServiceRow): string | null {
  if (row.protected) return `${row.name} is protected.`;
  if (row.parentId) return `${row.name} belongs to a compose stack; members share volumes inside their stack only.`;
  if (readSpec(row.spec).preview) return `${row.name} is a pull request preview, which comes and goes with its pull request.`;
  if (!sharingKinds.has(row.kind)) return `Only app and cron services share volumes, and ${row.name} is a ${row.kind} service.`;
  return null;
}

/**
 * Why `borrower` cannot mount `owner`'s volume `name`, as a VolumeChoice
 * blockedBy and a message; null when it can. Access is checked separately
 * (shareAccessBlock), since the guard runs it for the requester.
 */
export function shareBlock(
  db: PanelDb,
  borrower: ServiceRow,
  owner: ServiceRow,
  name: string,
  usedNames: ReadonlySet<string>,
): { blockedBy: NonNullable<Choice["blockedBy"]>; message: string } | null {
  if (owner.id === borrower.id) return { blockedBy: "kind", message: "A service cannot mount its own volume twice." };
  if (owner.projectId !== borrower.projectId)
    return { blockedBy: "kind", message: `${owner.name} is in another project; services share volumes inside one project.` };
  const kind = kindBlock(owner) ?? kindBlock(borrower);
  if (kind) return { blockedBy: "kind", message: kind };
  if (usedNames.has(name))
    return {
      blockedBy: "nameTaken",
      message: `${borrower.name} already has a volume named ${name}. Remove or unmount it first; two mounts of one service cannot share a name.`,
    };
  const ownerNodes = placementsOf(db, owner.id);
  const borrowerNodes = placementsOf(db, borrower.id);
  if (ownerNodes.length !== 1 || borrowerNodes.length !== 1)
    return {
      blockedBy: "placements",
      message: `${ownerNodes.length !== 1 ? owner.name : borrower.name} runs on more than one node; a shared volume lives on one node, so both must run on that node only.`,
    };
  if (ownerNodes[0] !== borrowerNodes[0])
    return {
      blockedBy: "otherNode",
      message: `${borrower.name} and ${owner.name} run on different nodes, and a volume lives on one node. Move ${borrower.name} to ${owner.name}'s node first.`,
    };
  // Until its first deploy the node does not know the owner, so its folder would count as left over once
  // nothing mounts it, and a cleanup of orphaned service data could delete what the other service wrote there.
  if (!owner.targetDeploymentId && !owner.stopped)
    return { blockedBy: "notDeployed", message: `${owner.name} has not been deployed yet. Deploy it first, then mount its volume.` };
  return null;
}

/** Mounting another service's volume lets this one read and change its data: services.update on the owner. */
export function shareAccessBlock(access: Access, ownerId: string, ownerName: string): string | null {
  return access.can("services.update", { type: "service", id: ownerId })
    ? null
    : `Mounting ${ownerName}'s volume needs the services.update permission on ${ownerName}.`;
}

/** The owner's own volume of that name (not one it mounts from elsewhere). */
function ownVolume(db: PanelDb, ownerId: string, name: string) {
  return db
    .select()
    .from(volumes)
    .where(and(eq(volumes.serviceId, ownerId), eq(volumes.name, name), eq(volumes.kind, "volume"), isNull(volumes.ownerServiceId)))
    .get();
}

/**
 * Shared mounts of a setVolumes call the service does not have yet (an
 * unchanged one was checked when it was added); with writable, also one
 * that goes from read only to read-write, which needs the owner's
 * permission again.
 */
export function newShares(
  db: PanelDb,
  borrowerId: string,
  wanted: readonly VolumeInput[],
  options: { writable?: boolean } = {},
): { v: VolumeInput & { ownerServiceId: string }; index: number }[] {
  const existing = db
    .select({ name: volumes.name, ownerId: volumes.ownerServiceId, readOnly: volumes.readOnly })
    .from(volumes)
    .where(and(eq(volumes.serviceId, borrowerId), eq(volumes.kind, "volume"), isNotNull(volumes.ownerServiceId)))
    .all();
  return wanted.flatMap((v, index) => {
    if (!v.ownerServiceId) return [];
    const had = existing.find((e) => e.name === v.name && e.ownerId === v.ownerServiceId);
    const isNew = !had || (options.writable === true && had.readOnly && !(v.readOnly ?? false));
    return isNew ? [{ v: v as VolumeInput & { ownerServiceId: string }, index }] : [];
  });
}

/**
 * The guard of setVolumes: mounting another service's volume lets this one
 * read and change its data, so each new shared mount, and one turned from
 * read only to read-write, needs services.update on its owner (FORBIDDEN).
 * Run for the requester, also when a model's call waits for approval.
 */
export function checkShareAccess(db: PanelDb, borrowerId: string, wanted: readonly VolumeInput[], access: Access): void {
  for (const { v, index } of newShares(db, borrowerId, wanted, { writable: true })) {
    const owner = db.select({ id: services.id, name: services.name }).from(services).where(eq(services.id, v.ownerServiceId)).get();
    if (!owner) continue;
    const denied = shareAccessBlock(access, owner.id, owner.name);
    if (denied)
      throw new OpError("FORBIDDEN", denied, { field: `volumes.${index}.ownerServiceId`, reason: "access", action: "services.update" });
  }
}

/**
 * Checks the shared mounts of a setVolumes call that are new (BAD_REQUEST,
 * NOT_FOUND or CONFLICT with a field and reason): an own volume of an app
 * or cron service of the same project, both on the same single node.
 */
export function checkSharedMounts(db: PanelDb, borrower: ServiceRow, wanted: readonly VolumeInput[]): void {
  const ownNames = new Set(wanted.filter((v) => !v.ownerServiceId).map((v) => v.name));
  for (const { v, index } of newShares(db, borrower.id, wanted)) {
    const field = `volumes.${index}.ownerServiceId`;
    const owner = db.select().from(services).where(eq(services.id, v.ownerServiceId)).get();
    if (!owner) throw new OpError("NOT_FOUND", "No service with this id.", { field });
    const source = ownVolume(db, owner.id, v.name);
    if (!source) {
      const borrowed = db
        .select({ ownerId: volumes.ownerServiceId })
        .from(volumes)
        .where(and(eq(volumes.serviceId, owner.id), eq(volumes.name, v.name), eq(volumes.kind, "volume")))
        .get();
      const from = borrowed?.ownerId ? serviceNames(db, [borrowed.ownerId]).get(borrowed.ownerId) : null;
      throw new OpError(
        "BAD_REQUEST",
        from
          ? `${owner.name} mounts ${v.name} from ${from}; mount ${from}'s volume instead.`
          : `${owner.name} has no volume named ${v.name}.`,
        { field: `volumes.${index}.name`, reason: "noVolume" },
      );
    }
    const block = shareBlock(db, borrower, owner, v.name, ownNames);
    if (block) throw new OpError("CONFLICT", block.message, { field, reason: block.blockedBy });
  }
}

/**
 * What a setVolumes call does to the service's current volume rows, refused
 * (CONFLICT, reason sharedVolume) where it would lose data without saying
 * so: dropping an own volume another service mounts, and turning a volume
 * name from own to shared (or back) in one call.
 */
export function checkVolumeChange(db: PanelDb, serviceId: string, wanted: readonly VolumeInput[]): void {
  const existing = db
    .select()
    .from(volumes)
    .where(and(eq(volumes.serviceId, serviceId), eq(volumes.kind, "volume")))
    .all();
  for (const e of existing) {
    const next = wanted.find((w) => w.name === e.name);
    if (next && (next.ownerServiceId ?? null) !== (e.ownerServiceId ?? null)) {
      throw new OpError(
        "CONFLICT",
        e.ownerServiceId
          ? next.ownerServiceId
            ? `${e.name} is mounted from another service. Unmount it first, then mount the other one.`
            : `${e.name} is mounted from another service. Unmount it first, then add a volume of this service's own.`
          : `${e.name} is a volume of this service's own, with its own data. Remove it first (its data is deleted), then mount the other service's volume.`,
        { field: "volumes", reason: "sharedVolume", volume: e.name },
      );
    }
    if (next || e.ownerServiceId) continue;
    const users = db
      .select({ id: volumes.serviceId })
      .from(volumes)
      .where(and(eq(volumes.ownerServiceId, serviceId), eq(volumes.name, e.name), ne(volumes.serviceId, serviceId)))
      .all()
      .map((r) => r.id);
    if (users.length === 0) continue;
    const names = [...serviceNames(db, users).values()];
    throw new OpError(
      "CONFLICT",
      `${list(names)} ${names.length > 1 ? "mount" : "mounts"} the volume ${e.name}. Unmount it in ${list(names)}'s Storage tab first, so no service loses its folder without being told.`,
      { field: "volumes", reason: "sharedVolume", volume: e.name },
    );
  }
}

/**
 * services.volumeChoices: other app and cron services' own volumes in the
 * project that the caller can see, and whether this service can mount each.
 */
export function volumeChoices(db: PanelDb, access: Access, borrower: ServiceRow): Choice[] {
  const owners = db
    .select()
    .from(services)
    .where(and(eq(services.projectId, borrower.projectId), ne(services.id, borrower.id)))
    .all()
    .filter((s) => sharingKinds.has(s.kind) && access.can("services.view", { type: "service", id: s.id }));
  if (owners.length === 0) return [];
  const rows = db
    .select()
    .from(volumes)
    .where(
      and(
        inArray(
          volumes.serviceId,
          owners.map((o) => o.id),
        ),
        eq(volumes.kind, "volume"),
        isNull(volumes.ownerServiceId),
      ),
    )
    .all();
  const mine = db
    .select()
    .from(volumes)
    .where(and(eq(volumes.serviceId, borrower.id), eq(volumes.kind, "volume")))
    .all();
  // A name any of its mounts uses (its own volumes, or one mounted from another service).
  const usedNames = new Set(mine.map((v) => v.name));
  const byId = new Map(owners.map((o) => [o.id, o]));
  return rows
    .map((v): Choice => {
      const owner = byId.get(v.serviceId) as ServiceRow;
      const mounted = mine.some((m) => m.ownerServiceId === owner.id && m.name === v.name);
      const block = mounted ? null : shareBlock(db, borrower, owner, v.name, usedNames);
      const denied = !mounted && !block ? shareAccessBlock(access, owner.id, owner.name) : null;
      return {
        ownerServiceId: owner.id,
        ownerName: owner.name,
        name: v.name,
        mountPath: v.mountPath,
        mounted,
        blockedBy: block?.blockedBy ?? (denied ? "access" : null),
      };
    })
    .sort((a, b) => a.ownerName.localeCompare(b.ownerName) || a.name.localeCompare(b.name));
}
