// An incident's evidence (Incident.dc.html): one row per read-only check
// the agent ran, with what the analysis read in it and, opened, the
// output as the node sent it (redacted) in a terminal-dark block. The node
// shows on each row when the incident has several.

import { Card, CardTitle } from "@seylo/ui/components/card";
import { Chip, type ChipProps } from "@seylo/ui/components/chip";
import { CodeBlock } from "@seylo/ui/components/code-block";
import { cn } from "@seylo/ui/lib/utils";
import { IconChevronRight } from "@tabler/icons-react";
import { useState } from "react";
import { t } from "../../i18n/t";
import { formatBytes } from "../../lib/format";
import { type Incident, sameUtcDay, utcDateTime, utcTime } from "./format";

type Evidence = Incident["evidence"][number];

const stateTones: Record<Evidence["status"], NonNullable<ChipProps["tone"]>> = {
  ok: "green",
  finding: "red",
  unavailable: "gray",
  failed: "amber",
};

export function EvidenceList({ incident }: { incident: Incident }) {
  const [open, setOpen] = useState<string | null>(null);
  const several = incident.nodes.length > 1;
  const nameOf = (id: string) => incident.nodes.find((node) => node.id === id)?.name ?? id;
  const size = incident.evidence.reduce((sum, item) => sum + new TextEncoder().encode(item.output).length, 0);
  return (
    <Card className="gap-0 px-0 pt-5 pb-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-5 pb-2.5">
        <CardTitle>{t("incidents.evidence.title")}</CardTitle>
        <span className="text-[12.5px] text-muted-foreground">
          {incident.evidence.length > 0 ? t("incidents.evidence.hint", { size: formatBytes(size) }) : t("incidents.evidence.hintEmpty")}
        </span>
      </div>
      {incident.evidence.length === 0 && <p className="m-0 px-5 pb-3 text-[13px] text-muted-foreground">{t("incidents.evidence.empty")}</p>}
      {incident.evidence.map((item) => {
        const expanded = open === item.id;
        const name = t(`incidents.checks.${item.check}`);
        return (
          <div key={item.id} className="border-t border-divider">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setOpen(expanded ? null : item.id)}
              className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1.5 border-0 bg-transparent px-5 py-[11px] text-left text-inherit transition-interactive hover:bg-raised"
            >
              <Chip tone={stateTones[item.status]} className="w-[92px] shrink-0 justify-center text-[11.5px]">
                {t(`incidents.evidence.states.${item.status}`)}
              </Chip>
              <span className="flex min-w-0 flex-[0_1_190px] flex-col">
                <span className="text-[13.5px] font-medium">{name}</span>
                {several && <span className="font-mono text-[11.5px] text-muted-foreground">{nameOf(item.nodeId)}</span>}
              </span>
              <span className={cn("min-w-0 flex-[1_1_260px] text-[13px]", item.finding ? "text-ink-strong" : "text-muted-foreground")}>
                {item.finding || t("incidents.evidence.noFinding")}
              </span>
              <IconChevronRight
                size={14}
                stroke={2}
                aria-hidden="true"
                className={cn("ml-auto shrink-0 text-ink-faint transition-transform", expanded && "rotate-90")}
              />
            </button>
            {expanded && (
              <div className="flex flex-col gap-1.5 px-5 pb-3">
                <CodeBlock code={item.output || "-"} tone="dark" maxHeight={360} />
                <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                  <span>{t("incidents.evidence.ranAt", { at: utcDateTime(item.ranAt, true) })}</span>
                  {item.since && item.until && (
                    <span>
                      {t("incidents.evidence.window", {
                        from: utcDateTime(item.since, true),
                        to: sameUtcDay(item.since, item.until) ? utcTime(item.until, true) : utcDateTime(item.until, true),
                      })}
                    </span>
                  )}
                  {item.truncated && <span>{t("incidents.evidence.truncated")}</span>}
                </span>
              </div>
            )}
          </div>
        );
      })}
    </Card>
  );
}
