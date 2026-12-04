// The three cards over the Incidents list (Main.dc.html): incidents in the
// last 30 days with today's count, the downtime with the nodes that were
// away longest, and where the analyzed ones came from as a bar.

import { Skeleton, SkeletonText } from "@seylo/ui/components/skeleton";
import { StatTile } from "@seylo/ui/components/stat-tile";
import { cn } from "@seylo/ui/lib/utils";
import { t } from "../../i18n/t";
import { formatSpan } from "./format";
import { type CauseGroup, causeLine, causeSummary, downtimeLine, groupColors, type Stats } from "./stats";

const grid = "grid grid-cols-1 gap-3 md:grid-cols-3";
const groups: CauseGroup[] = ["network", "power", "servers", "other"];

export function StatCards({ stats }: { stats: Stats }) {
  const causes = causeSummary(stats.byCause);
  return (
    <div className={grid}>
      <StatTile
        label={t("incidents.stats.count")}
        value={stats.last30Days}
        hint={stats.today > 0 ? t("incidents.stats.today", { count: stats.today }) : t("incidents.stats.noneToday")}
      />
      <StatTile
        label={t("incidents.stats.downtime")}
        value={formatSpan(stats.downtimeMs)}
        hint={stats.downtimeMs > 0 ? downtimeLine(stats.downtimeByNode) : t("incidents.stats.noDowntime")}
      />
      {/* StatTile's own look, with the bar between the value and the line under it. */}
      <div data-slot="stat-tile" className="flex min-w-0 flex-col gap-1.5 rounded-card bg-card px-[18px] py-4 shadow-card">
        <span className="truncate text-[12.5px] text-muted-foreground">{t("incidents.stats.causes")}</span>
        <span className="truncate text-[22px] font-semibold tracking-[-0.02em] tabular-nums">
          {causes.total > 0
            ? t("incidents.stats.provider", { count: causes.provider, total: causes.total })
            : t("incidents.stats.noneAnalyzed")}
        </span>
        {causes.total > 0 && (
          <div aria-hidden="true" className="flex h-1.5 gap-[3px] overflow-hidden rounded-full">
            {groups
              .filter((group) => causes.groups[group] > 0)
              .map((group) => (
                <span key={group} className={cn("h-full", groupColors[group])} style={{ flexGrow: causes.groups[group] }} />
              ))}
          </div>
        )}
        <span className="text-[12px] text-muted-foreground">
          {causes.total > 0 ? causeLine(causes) : t("incidents.stats.noneAnalyzedHint")}
        </span>
      </div>
    </div>
  );
}

export function StatCardsSkeleton() {
  return (
    <div className={grid} aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex min-w-0 flex-col gap-1.5 rounded-card bg-card px-[18px] py-4 shadow-card">
          <SkeletonText className="w-36 text-[12.5px]" />
          <SkeletonText className="w-20 text-[22px]" />
          {i === 2 && <Skeleton className="h-1.5 rounded-full" />}
          <SkeletonText className="w-40 text-[12px]" />
        </div>
      ))}
    </div>
  );
}
