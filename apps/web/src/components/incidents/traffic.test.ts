import { describe, expect, test } from "bun:test";
import { niceMax, type TrafficMinute, trafficGeometry } from "./traffic";

const minute = (iso: string, rxBps: number, txBps: number): TrafficMinute => ({
  t: iso,
  rxBps,
  txBps,
  gatewayLoss: 0,
  internetLoss: 0,
  carrierDown: false,
});

test("niceMax rounds up to 1, 2, 2.5 or 5 times a power of ten", () => {
  expect(niceMax(0)).toBe(1);
  expect(niceMax(7)).toBe(10);
  expect(niceMax(180)).toBe(200);
  expect(niceMax(2_400_000)).toBe(2_500_000);
  expect(niceMax(3_100_000)).toBe(5_000_000);
});

describe("trafficGeometry", () => {
  const minutes = Array.from({ length: 31 }, (_, i) => {
    const at = new Date(Date.parse("2026-12-04T12:40:00Z") + i * 60_000).toISOString();
    const cut = i >= 11 && i <= 20;
    return minute(at, cut ? 0 : 2_000_000, 1_500_000);
  });

  test("lines span the width, the band marks the outage, ticks fall on round minutes", () => {
    const chart = trafficGeometry(minutes, { from: "2026-12-04T12:50:57Z", to: "2026-12-04T13:00:17Z" }, 0);
    expect(chart).not.toBeNull();
    if (!chart) return;
    expect(chart.max).toBe(2_000_000);
    expect(chart.rx.startsWith("M0.0 ")).toBe(true);
    expect(chart.rx).toContain("L600.0 ");
    expect(chart.band?.left).toBeCloseTo(36.54, 1);
    expect(chart.band?.width).toBeCloseTo(31.11, 1);
    expect(chart.ticks.map((tick) => new Date(tick.at).toISOString().slice(11, 16))).toEqual(["12:40", "12:50", "13:00", "13:10"]);
  });

  test("an ongoing outage runs to now, and one point is no chart", () => {
    const chart = trafficGeometry(minutes, { from: "2026-12-04T13:05:00Z", to: null }, Date.parse("2026-12-04T14:00:00Z"));
    expect((chart?.band?.left ?? 0) + (chart?.band?.width ?? 0)).toBeCloseTo(100, 5);
    expect(trafficGeometry(minutes.slice(0, 1), { from: "2026-12-04T12:40:00Z", to: null }, 0)).toBeNull();
  });
});
