// A service's network (services.setNetwork, 0.2.30): "project", the
// project's private network, or "none", no network at all (docker
// --network none). Without one the panel refuses what needs it (domains,
// ports, IP:port access, timed exposes, the Cloudflare tunnel, previews, a
// TCP or HTTP health check: CONFLICT noNetwork), so the screens turn those
// off with a line saying why instead.

import { OpError } from "@seylo/ops";
import { isPanelService } from "../../lib/service-display";
import { isDatabaseKind } from "./status";
import type { ServiceDetail } from "./use-service";

export type NetworkMode = ServiceDetail["network"];

/** What services.setNetwork's inUse refusal lists in details.blockers: what the service has that needs a network. */
export const networkBlockers = ["domains", "ports", "exposures", "tunnel", "previews", "healthCheck"] as const;
export type NetworkBlocker = (typeof networkBlockers)[number];

/** The service is set to run without a network (from its next deploy, if not yet): what needs one is refused. */
export function hasNoNetwork(service: Pick<ServiceDetail, "network">): boolean {
  return service.network === "none";
}

/**
 * Why the Network setting is not this page's to change, or null when it is:
 * "kind" for databases, Boxes, compose stacks and the panel (they need
 * their network), "member" for a compose member (network_mode in the
 * stack's compose file sets it).
 */
export function networkLock(service: Pick<ServiceDetail, "id" | "kind" | "parentId" | "protected">): "kind" | "member" | null {
  if (isDatabaseKind(service.kind) || service.kind === "box" || service.kind === "compose") return "kind";
  if (isPanelService(service) || service.protected) return "kind";
  if (service.parentId !== null) return "member";
  return null;
}

/** The network the running version keeps until the next deploy, when it is not the one set; null otherwise (and before the first deploy). */
export function pendingNetwork(service: Pick<ServiceDetail, "network" | "liveNetwork">): NetworkMode | null {
  const live = service.liveNetwork ?? null;
  return live !== null && service.network !== undefined && live !== service.network ? live : null;
}

/** What needs a network, from services.setNetwork's inUse refusal (in the panel's order); null for any other error. */
export function refusedFor(error: unknown): NetworkBlocker[] | null {
  if (!(error instanceof OpError) || error.details?.reason !== "inUse") return null;
  const listed = (error.details.blockers ?? "").split(",").map((b) => b.trim());
  const known = listed.filter((b): b is NetworkBlocker => (networkBlockers as readonly string[]).includes(b));
  return known.length > 0 ? known : null;
}
