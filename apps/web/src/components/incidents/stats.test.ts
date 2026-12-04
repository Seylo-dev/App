import { expect, test } from "bun:test";
import { causeLine, causeSummary, downtimeLine } from "./stats";

test("causes group into network, power, servers and other", () => {
  const summary = causeSummary([
    { cause: "provider_network", count: 1 },
    { cause: "provider_routing", count: 1 },
    { cause: "power", count: 2 },
  ]);
  expect(summary).toEqual({ total: 4, provider: 4, groups: { network: 2, power: 2, servers: 0, other: 0 } });
  expect(causeLine(summary)).toBe("2 network · 2 power · 0 on the servers");
  const withOther = causeSummary([
    { cause: "agent", count: 1 },
    { cause: "unknown", count: 1 },
  ]);
  expect(withOther.provider).toBe(0);
  expect(causeLine(withOther)).toBe("0 network · 0 power · 1 on the servers · 1 other");
});

test("downtime names the three nodes away longest", () => {
  expect(
    downtimeLine([
      { nodeId: "a", name: "il-ra", ms: 18_660_000 },
      { nodeId: "b", name: "il-tlv", ms: 68_400_000 },
      { nodeId: "c", name: "de-fsn", ms: 0 },
      { nodeId: "d", name: "us-ash", ms: 60_000 },
      { nodeId: "e", name: "fr-gra", ms: 120_000 },
    ]),
  ).toBe("il-tlv 19h 0m · il-ra 5h 11m · fr-gra 2m 0s");
});
