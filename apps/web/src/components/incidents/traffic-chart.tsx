// An incident's network traffic (Incident.dc.html): the node recorder's
// minutes around the outage as two lines, received and sent, the outage as
// a red band with how long it lasted, a quiet grid with the y axis's round
// top and middle, and time ticks on round minutes (UTC). Plain SVG: the
// lines are straight segments, so a cut to zero reads as a cliff, not a
// curve. Labels are HTML over the SVG, so they never stretch with it.

import { Card, CardTitle } from "@seylo/ui/components/card";
import { t } from "../../i18n/t";
import { formatRate } from "../../lib/format";
import { formatSpan, utcTime } from "./format";
import { chartHeight, chartWidth, type TrafficMinute, trafficGeometry } from "./traffic";

export function TrafficChart({
  node,
  minutes,
  outage,
  now,
}: {
  node: string;
  minutes: readonly TrafficMinute[];
  outage: { from: string; to: string | null };
  now: number;
}) {
  const chart = trafficGeometry(minutes, outage, now);
  if (!chart) return null;
  const outageMs = (outage.to ? Date.parse(outage.to) : now) - Date.parse(outage.from);
  const label = t("incidents.traffic.chart", {
    node,
    from: utcTime(new Date(chart.from).toISOString()),
    to: utcTime(new Date(chart.to).toISOString()),
  });
  return (
    <Card className="gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <CardTitle>{t("incidents.traffic.title", { node })}</CardTitle>
        <Legend color="bg-chart-1" text={t("incidents.traffic.received")} />
        <Legend color="bg-chart-2" text={t("incidents.traffic.sent")} />
        <span className="text-xs text-muted-foreground sm:ml-auto">{t("incidents.traffic.unit")}</span>
      </div>
      <div className="relative">
        {chart.band && (
          <span
            className="pointer-events-none absolute top-2 z-10 -translate-x-1/2 whitespace-nowrap text-[11.5px] font-medium text-chip-red-fg"
            style={{ left: `${Math.min(88, Math.max(12, chart.band.left + chart.band.width / 2))}%` }}
          >
            {t("incidents.traffic.cutOff", { duration: formatSpan(outageMs) })}
          </span>
        )}
        <span className="pointer-events-none absolute top-0 left-0 z-10 text-[11px] text-muted-foreground tabular-nums">
          {formatRate(chart.max)}
        </span>
        <svg
          viewBox={`0 0 ${chartWidth} ${chartHeight}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={label}
          className="block h-[180px] w-full overflow-visible"
        >
          <path
            d={`M0 ${chartHeight / 2 + 5}H${chartWidth}M0 ${chartHeight}H${chartWidth}`}
            className="stroke-grid-line"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          {chart.band && (
            <rect
              x={(chart.band.left / 100) * chartWidth}
              y={0}
              width={(chart.band.width / 100) * chartWidth}
              height={chartHeight}
              className="fill-chip-red-bg"
            />
          )}
          <path d={chart.rxArea} className="fill-chart-1" fillOpacity={0.08} />
          <path
            d={chart.tx}
            fill="none"
            className="stroke-chart-2"
            strokeWidth={2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d={chart.rx}
            fill="none"
            className="stroke-chart-1"
            strokeWidth={2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </div>
      <div aria-hidden="true" className="relative h-4 font-mono text-[11.5px] text-muted-foreground">
        {chart.ticks.map((tick) => (
          <span
            key={tick.at}
            className="absolute top-0 whitespace-nowrap"
            style={{
              left: `${tick.left}%`,
              transform: tick.left < 4 ? "none" : tick.left > 96 ? "translateX(-100%)" : "translateX(-50%)",
            }}
          >
            {utcTime(new Date(tick.at).toISOString())}
          </span>
        ))}
      </div>
    </Card>
  );
}

function Legend({ color, text }: { color: string; text: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-strong">
      <span className={`h-[3px] w-2.5 rounded-sm ${color}`} />
      {text}
    </span>
  );
}
