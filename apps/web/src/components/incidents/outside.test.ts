import { expect, test } from "bun:test";
import type { Incident } from "./format";
import { outsideCards, portLine } from "./outside";

type FirstLook = Incident["firstLooks"][number];

const nodes = [{ id: "n1", name: "il-tlv" }];

test("portLine groups ports by what they answered", () => {
  expect(
    portLine([
      { port: 22, result: "timeout" },
      { port: 80, result: "open" },
      { port: 443, result: "timeout" },
    ]),
  ).toBe("22, 443 timed out · 80 open");
});

test("one card per vantage point, toned by what answered", () => {
  const look: FirstLook = {
    at: "2026-12-04T02:36:40Z",
    verdict: "",
    panel: [
      { nodeId: "n1", address: "203.0.113.5", port: 22, result: "timeout", ms: null },
      { nodeId: "n1", address: "203.0.113.5", port: 443, result: "timeout", ms: null },
    ],
    peers: [
      {
        fromNodeId: "n2",
        fromNodeName: "de-fsn-1",
        targetNodeId: "n1",
        address: "203.0.113.5",
        sameSubnet: false,
        pingSent: 4,
        pingReceived: 4,
        rttMs: 41.26,
        neighborState: "",
        tcp: [{ port: 22, result: "open" }],
        error: null,
      },
    ],
    routing: { nodeId: "n1", address: "203.0.113.5", prefix: "203.0.113.0/24", originAsns: [64500], seenBy: 17, totalPeers: 322 },
  };
  const cards = outsideCards(look, nodes);
  expect(cards.map((c) => [c.title, c.tone])).toEqual([
    ["From the panel", "bad"],
    ["From de-fsn-1", "good"],
    ["Public routing", "bad"],
  ]);
  expect(cards[0]?.text).toBe("22, 443 timed out");
  expect(cards[1]?.text).toBe("4 of 4 pings answered · 41.3 ms · 22 open");
  expect(cards[2]?.text).toBe("17 of 322 peers see 203.0.113.0/24");
  expect(cards[2]?.detail).toBe("Announced by AS64500");
  expect(outsideCards(undefined, nodes)).toEqual([]);
});

test("a refused port means the machine answered", () => {
  const look: FirstLook = {
    at: "2026-12-04T02:36:40Z",
    verdict: "",
    panel: [
      { nodeId: "n1", address: "203.0.113.5", port: 22, result: "refused", ms: null },
      { nodeId: "n1", address: "203.0.113.5", port: 443, result: "timeout", ms: null },
    ],
    peers: [],
    routing: null,
  };
  expect(outsideCards(look, nodes)[0]?.tone).toBe("warn");
});
