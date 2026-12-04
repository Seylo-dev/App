import { describe, expect, test } from "bun:test";
import { causeText, causeTone, downFor, formatSpan, modelLabel, sameUtcDay, utcDateTime, utcRange, utcTime } from "./format";

describe("formatSpan", () => {
  test("seconds, minutes, hours and days", () => {
    expect(formatSpan(41_000)).toBe("41s");
    expect(formatSpan(560_000)).toBe("9m 20s");
    expect(formatSpan(17_460_000)).toBe("4h 51m");
    expect(formatSpan((2 * 24 + 3) * 3_600_000 + 5 * 60_000)).toBe("2d 3h");
  });
  test("never negative", () => {
    expect(formatSpan(-5000)).toBe("0s");
  });
});

describe("UTC times", () => {
  const at = "2026-12-04T12:50:57.400Z";
  test("time, day and both", () => {
    expect(utcTime(at)).toBe("12:50");
    expect(utcTime(at, true)).toBe("12:50:57");
    expect(utcDateTime(at, true)).toBe("Dec 4, 12:50:57");
    expect(utcTime("not a date")).toBe("-");
  });
  test("a range names the day once, both days past midnight", () => {
    expect(utcRange(at, "2026-12-04T13:00:17Z")).toBe("Dec 4, 12:50:57 - 13:00:17 UTC");
    expect(utcRange("2026-12-04T23:50:00Z", "2026-12-05T00:10:00Z")).toBe("Dec 4, 23:50:00 - Dec 5, 00:10:00 UTC");
    expect(sameUtcDay("2026-12-04T00:00:00Z", "2026-12-04T23:59:59Z")).toBe(true);
  });
});

test("downFor counts to now while ongoing", () => {
  const startedAt = "2026-12-04T02:34:53Z";
  expect(downFor({ startedAt, endedAt: "2026-12-04T07:25:53Z" }, 0)).toBe(4 * 3_600_000 + 51 * 60_000);
  expect(downFor({ startedAt, endedAt: null }, Date.parse(startedAt) + 380_000)).toBe(380_000);
});

test("causes: the analysis's label first, else the cause's name, tones by cause", () => {
  expect(causeText({ cause: "power", causeLabel: "Power or rack" })).toBe("Power or rack");
  expect(causeText({ cause: "provider_network", causeLabel: null })).toBe("Provider network");
  expect(causeText({ cause: null, causeLabel: null })).toBeNull();
  expect(causeTone("provider_routing")).toBe("sky");
  expect(causeTone("power")).toBe("amber");
  expect(causeTone(null)).toBe("gray");
});

test("modelLabel names the tiers and passes anything else through", () => {
  expect(modelLabel("opus")).toBe("Opus");
  expect(modelLabel("claude-x")).toBe("claude-x");
  expect(modelLabel(null)).toBeNull();
});
