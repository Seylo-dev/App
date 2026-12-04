// An incident's timeline (Incident.dc.html): the verdict's when there is
// one, else what the panel itself saw and did. A dot per entry (red the
// problem, green the recovery, blue the rest), the time in UTC with
// seconds (and the day when the incident ran past midnight) and the node
// the entry is about.

import { Card, CardTitle } from "@seylo/ui/components/card";
import { Chip } from "@seylo/ui/components/chip";
import { cn } from "@seylo/ui/lib/utils";
import { t } from "../../i18n/t";
import { type Incident, sameUtcDay, utcDateTime, utcTime } from "./format";

type Entry = Incident["log"][number];

const dots: Record<Entry["tone"], string> = { bad: "bg-status-error", good: "bg-status-ok", info: "bg-chart-1" };

export function Timeline({ incident }: { incident: Incident }) {
  const entries = incident.verdict && incident.verdict.timeline.length > 0 ? incident.verdict.timeline : incident.log;
  const days = entries.length > 0 && !entries.every((entry) => sameUtcDay(entry.at, entries[0]?.at ?? entry.at));
  const nameOf = (id: string) => incident.nodes.find((node) => node.id === id)?.name ?? null;
  return (
    <Card className="gap-1">
      <CardTitle className="mb-2.5">{t("incidents.timeline.title")}</CardTitle>
      {entries.length === 0 && <p className="m-0 text-[13px] text-muted-foreground">{t("incidents.timeline.empty")}</p>}
      <ol className="m-0 flex list-none flex-col p-0">
        {entries.map((entry, i) => {
          const node = entry.nodeId ? nameOf(entry.nodeId) : null;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: entries have no id and keep their order.
            <li key={i} className="flex items-start gap-3 py-[7px]">
              <span className={cn("shrink-0 pt-px font-mono text-[12.5px] text-ink-strong tabular-nums", days ? "w-[118px]" : "w-16")}>
                {days ? utcDateTime(entry.at, true) : utcTime(entry.at, true)}
              </span>
              <span aria-hidden="true" className={cn("mt-1.5 size-2 shrink-0 rounded-full", dots[entry.tone])} />
              <span className="min-w-0 flex-1 text-[13.5px] leading-normal">{entry.text}</span>
              {node && (
                <Chip tone="track" className="shrink-0 px-[7px] py-px text-[11.5px] font-normal">
                  {node}
                </Chip>
              )}
            </li>
          );
        })}
      </ol>
    </Card>
  );
}
