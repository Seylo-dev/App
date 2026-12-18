import { describe, expect, test } from "bun:test";
import { OpError } from "@seylo/ops";
import { panelServiceId } from "../../lib/service-display";
import { hasNoNetwork, networkLock, pendingNetwork, refusedFor } from "./network";
import type { ServiceDetail } from "./use-service";

const service = (over: Partial<ServiceDetail> = {}) =>
  ({
    id: "svcworker0000001",
    kind: "app",
    parentId: null,
    protected: false,
    network: "project",
    liveNetwork: "project",
    ...over,
  }) as ServiceDetail;

describe("network", () => {
  test("no network only when it is set to none", () => {
    expect(hasNoNetwork(service({ network: "none" }))).toBe(true);
    expect(hasNoNetwork(service())).toBe(false);
    // A panel before 0.2.30 sends no network: the project network, as always.
    expect(hasNoNetwork(service({ network: undefined }))).toBe(false);
  });

  test("apps and cron services choose; members follow their compose file; databases, Boxes, stacks and the panel cannot", () => {
    expect(networkLock(service())).toBeNull();
    expect(networkLock(service({ kind: "cron" }))).toBeNull();
    expect(networkLock(service({ parentId: "svcstack00000001" }))).toBe("member");
    for (const kind of ["postgres", "redis", "box", "compose"] as const) expect(networkLock(service({ kind }))).toBe("kind");
    expect(networkLock(service({ id: panelServiceId }))).toBe("kind");
    expect(networkLock(service({ protected: true }))).toBe("kind");
  });

  test("the running version's network shows until the next deploy, and not before the first", () => {
    expect(pendingNetwork(service({ network: "none", liveNetwork: "project" }))).toBe("project");
    expect(pendingNetwork(service({ network: "project", liveNetwork: "none" }))).toBe("none");
    expect(pendingNetwork(service({ network: "none", liveNetwork: "none" }))).toBeNull();
    expect(pendingNetwork(service({ network: "none", liveNetwork: null }))).toBeNull();
    expect(pendingNetwork(service({ network: undefined, liveNetwork: undefined }))).toBeNull();
  });

  test("the inUse refusal lists what needs a network; anything else is the panel's message", () => {
    const inUse = new OpError("CONFLICT", "Remove its domains and ports first.", {
      reason: "inUse",
      blockers: "domains,ports, healthCheck,somethingNew",
    });
    expect(refusedFor(inUse)).toEqual(["domains", "ports", "healthCheck"]);
    expect(refusedFor(new OpError("CONFLICT", "Databases need their network.", { reason: "kind" }))).toBeNull();
    expect(refusedFor(new OpError("CONFLICT", "Update the node.", { reason: "agentTooOld" }))).toBeNull();
    expect(refusedFor(new OpError("CONFLICT", "?", { reason: "inUse", blockers: "" }))).toBeNull();
    expect(refusedFor(new Error("network down"))).toBeNull();
    expect(refusedFor(null)).toBeNull();
  });
});
