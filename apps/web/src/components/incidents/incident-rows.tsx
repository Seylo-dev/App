// The Incidents list's rows (Main.dc.html): what happened with the nodes
// and how sure the analysis is (when not highly), the cause, when it
// started (UTC), how long the nodes were away and the status. A row is a
// link to the incident. Ongoing ones are marked live (a red edge and a
// pulsing dot) and their time away counts up. From md up the columns line
// up under a header row; on a phone each row wraps.

import { Chip } from "@seylo/ui/components/chip";
import { Skeleton, SkeletonText } from "@seylo/ui/components/skeleton";
import { cn } from "@seylo/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import type * as React from "react";
import { t } from "../../i18n/t";
import { useServerNow } from "../service/use-now";
import { CauseChip, StatusChip } from "./chips";
import { downFor, formatSpan, type Summary, utcDateTime } from "./format";

const columns = {
  cause: "md:flex-[0_0_150px]",
  started: "md:flex-[0_0_120px]",
  duration: "md:flex-[0_0_84px]",
  status: "md:flex-[0_0_100px]",
};

export function IncidentRows({ incidents, empty }: { incidents: Summary[]; empty: React.ReactNode }) {
  // Only an ongoing incident's time away moves.
  const now = useServerNow(incidents.some((incident) => incident.status === "ongoing") ? 1000 : 0);
  return (
    <div className="flex flex-col">
      <div aria-hidden="true" className="hidden gap-4 bg-raised px-[18px] py-[11px] text-xs font-medium text-muted-foreground md:flex">
        <span className="min-w-0 flex-1">{t("incidents.columns.what")}</span>
        <span className={columns.cause}>{t("incidents.columns.cause")}</span>
        <span className={columns.started}>{t("incidents.columns.started")}</span>
        <span className={columns.duration}>{t("incidents.columns.duration")}</span>
        <span className={columns.status}>{t("incidents.columns.status")}</span>
      </div>
      {incidents.length === 0 ? (
        empty
      ) : (
        <ul aria-label={t("incidents.list")} className="m-0 flex list-none flex-col p-0">
          {incidents.map((incident) => (
            <IncidentRow key={incident.id} incident={incident} now={now} />
          ))}
        </ul>
      )}
    </div>
  );
}

function IncidentRow({ incident, now }: { incident: Summary; now: number }) {
  const live = incident.status === "ongoing";
  return (
    <li className="border-t border-divider first:border-t-0 md:first:border-t">
      <Link
        to="/incidents/$incidentId"
        params={{ incidentId: incident.id }}
        data-status-live={live || undefined}
        className={cn(
          "flex flex-wrap items-center gap-x-4 gap-y-2 px-[18px] py-3.5 text-inherit no-underline transition-interactive hover:bg-raised",
          live && "shadow-[inset_3px_0_0_var(--status-error)]",
        )}
      >
        <span className="flex min-w-0 flex-[1_1_100%] flex-col gap-[5px] md:flex-[1_1_0%]">
          <span className="text-sm font-medium text-foreground">{incident.title}</span>
          <span className="flex flex-wrap items-center gap-1.5">
            {incident.nodes.map((node) => (
              <Chip key={node.id} tone="track" mono className="px-[7px] py-px text-[11.5px] font-normal">
                {node.name}
              </Chip>
            ))}
            {incident.confidence && incident.confidence !== "high" && (
              <span className="text-xs text-muted-foreground">{t(`incidents.confidence.${incident.confidence}`)}</span>
            )}
          </span>
        </span>
        <span className={cn("min-w-0", columns.cause)}>
          {incident.cause || incident.causeLabel ? (
            <CauseChip incident={incident} />
          ) : (
            incident.status === "resolved" && <span className="text-xs text-muted-foreground">{t("incidents.noCause")}</span>
          )}
        </span>
        <span className={cn("text-[13px] text-ink-strong tabular-nums", columns.started)}>{utcDateTime(incident.startedAt)}</span>
        <span className={cn("text-[13px] text-ink-strong tabular-nums", columns.duration)}>{formatSpan(downFor(incident, now))}</span>
        <span className={columns.status}>
          <StatusChip status={incident.status} />
        </span>
      </Link>
    </li>
  );
}

export function IncidentRowsSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-hidden="true" className="flex flex-col">
      <div className="hidden gap-4 bg-raised px-[18px] py-[11px] md:flex">
        <SkeletonText className="w-24 text-xs" />
      </div>
      {Array.from({ length: rows }, (_, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows.
          key={i}
          className="flex flex-wrap items-center gap-4 border-t border-divider px-[18px] py-3.5 first:border-t-0 md:first:border-t"
        >
          <span className="flex min-w-0 flex-[1_1_100%] flex-col gap-[5px] md:flex-[1_1_0%]">
            <SkeletonText className="w-80 max-w-full text-sm" />
            <Skeleton className="h-[19px] w-14 rounded-chip" />
          </span>
          <Skeleton className={cn("h-[22px] w-28 rounded-chip", columns.cause)} />
          <SkeletonText className={cn("w-24 text-[13px]", columns.started)} />
          <SkeletonText className={cn("w-14 text-[13px]", columns.duration)} />
          <Skeleton className={cn("h-[22px] w-20 rounded-chip", columns.status)} />
        </div>
      ))}
    </div>
  );
}
