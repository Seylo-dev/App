// The geometry of an incident's traffic chart (traffic-chart.tsx): the
// recorder's minutes as two straight lines (received, sent) in a fixed
// viewBox the SVG stretches to its width, the outage as a band from when
// the node was last heard to when it came back, time ticks on round
// minutes and a round top for the y axis. Pure, so it is tested without a
// browser.

import type { incidents } from "@seylo/ops";

export type TrafficMinute = incidents.Incident["traffic"][number]["minutes"][number];

export const chartWidth = 600;
export const chartHeight = 180;
/** Room above the highest point, so a peak never touches the top edge. */
const headroom = 10;

/** The smallest of 1, 2, 2.5 or 5 times a power of ten at or above the value (1 for nothing). */
export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

const tickSteps = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440];

export interface TrafficGeometry {
  rx: string;
  tx: string;
  /** The area under the received line. */
  rxArea: string;
  max: number;
  /** The outage band in percent of the width; null when it falls outside the minutes. */
  band: { left: number; width: number } | null;
  /** Round minutes on the time axis: where (percent) and when. */
  ticks: { at: number; left: number }[];
  from: number;
  to: number;
}

export function trafficGeometry(
  minutes: readonly TrafficMinute[],
  outage: { from: string; to: string | null },
  now: number,
): TrafficGeometry | null {
  const points = minutes
    .map((m) => ({ t: Date.parse(m.t), rx: Math.max(0, m.rxBps), tx: Math.max(0, m.txBps) }))
    .filter((p) => Number.isFinite(p.t));
  if (points.length < 2) return null;
  const from = points[0]?.t as number;
  const to = points.at(-1)?.t as number;
  const span = Math.max(1, to - from);
  const max = niceMax(Math.max(...points.map((p) => Math.max(p.rx, p.tx))));
  const x = (time: number) => ((time - from) / span) * chartWidth;
  const y = (value: number) => chartHeight - (value / max) * (chartHeight - headroom);
  const line = (pick: (p: (typeof points)[number]) => number) =>
    points.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.t).toFixed(1)} ${y(pick(p)).toFixed(1)}`).join(" ");
  const rx = line((p) => p.rx);

  const start = Date.parse(outage.from);
  const end = outage.to ? Date.parse(outage.to) : now;
  const left = Math.max(0, Math.min(1, (start - from) / span));
  const right = Math.max(0, Math.min(1, (end - from) / span));
  const band = Number.isFinite(start) && right > left ? { left: left * 100, width: (right - left) * 100 } : null;

  const minute = 60_000;
  const step = (tickSteps.find((s) => span / (s * minute) <= 5) ?? 1440) * minute;
  const ticks: { at: number; left: number }[] = [];
  for (let at = Math.ceil(from / step) * step; at <= to; at += step) ticks.push({ at, left: ((at - from) / span) * 100 });

  return {
    rx,
    tx: line((p) => p.tx),
    rxArea: `${rx} L${chartWidth} ${chartHeight} L0 ${chartHeight} Z`,
    max,
    band,
    ticks,
    from,
    to,
  };
}
