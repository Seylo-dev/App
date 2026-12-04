import { describe, expect, test } from "bun:test";
import type { Incident } from "./format";
import { progressSteps } from "./steps";

type Input = Parameters<typeof progressSteps>[0];

const look = { at: "2026-12-04T02:36:40Z", verdict: "", panel: [], peers: [], routing: null } satisfies Incident["firstLooks"][number];
const evidence = {
  id: "e1",
  nodeId: "n1",
  check: "uptime",
  status: "ok",
  finding: "",
  output: "",
  truncated: false,
  since: null,
  until: null,
  ranAt: "2026-12-04T07:26:10Z",
} satisfies Incident["evidence"][number];

const base: Input = {
  status: "ongoing",
  analysis: "waiting",
  detectedAt: "2026-12-04T02:35:53Z",
  endedAt: null,
  analyzedAt: null,
  firstLooks: [],
  evidence: [],
};

const states = (input: Input) => progressSteps(input).map((step) => step.state);

describe("progressSteps", () => {
  test("just detected: the first look is next, the node is still away", () => {
    expect(states(base)).toEqual(["done", "current", "current", "pending", "pending"]);
  });
  test("with a first look it is only waiting for the nodes", () => {
    const steps = progressSteps({ ...base, firstLooks: [look] });
    expect(steps.map((s) => s.state)).toEqual(["done", "done", "current", "pending", "pending"]);
    expect(steps[1]?.hint).toBe("02:36:40");
  });
  test("back and analyzing: evidence read, the AI at work", () => {
    const analyzing: Input = { ...base, status: "analyzing", analysis: "running", endedAt: "2026-12-04T07:25:53Z", firstLooks: [look] };
    expect(states(analyzing)).toEqual(["done", "done", "done", "current", "pending"]);
    const steps = progressSteps({ ...analyzing, evidence: [evidence] });
    expect(steps.map((s) => s.state)).toEqual(["done", "done", "done", "done", "current"]);
    expect(steps[2]?.hint).toBe("Back 07:25:53");
    expect(steps[3]?.hint).toBe("1 check");
  });
  test("failed and skipped analyses say so", () => {
    expect(
      states({ ...base, status: "resolved", analysis: "failed", endedAt: "2026-12-04T07:25:53Z", firstLooks: [look] }).slice(3),
    ).toEqual(["failed", "failed"]);
    expect(states({ ...base, status: "resolved", analysis: "skipped", endedAt: "2026-12-04T07:25:53Z" })).toEqual([
      "done",
      "skipped",
      "done",
      "skipped",
      "skipped",
    ]);
  });
});
