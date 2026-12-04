// The cards of an incident that is still ongoing (Ongoing.dc.html): the
// latest first look (worked out from the checks, without the AI), the
// checks from outside as one tile per vantage point, what the outage
// breaks right now and what to do meanwhile. The last two are fixed advice
// with the nodes' names in it: the panel cannot know more before the nodes
// are back.

import { Card, CardTitle } from "@seylo/ui/components/card";
import { cn } from "@seylo/ui/lib/utils";
import { IconRadar } from "@tabler/icons-react";
import { t } from "../../i18n/t";
import { formatNames } from "../../lib/format";
import { type Incident, nodeNames, utcTime } from "./format";
import { type CheckTone, outsideCards } from "./outside";

/** The newest first look: the panel takes a new one now and then while the node is away. */
function latestLook(incident: Incident) {
  return incident.firstLooks.reduce<Incident["firstLooks"][number] | undefined>(
    (latest, look) => (!latest || Date.parse(look.at) > Date.parse(latest.at) ? look : latest),
    undefined,
  );
}

export function FirstLookCard({ incident }: { incident: Incident }) {
  const look = latestLook(incident);
  return (
    <Card className="gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <IconRadar size={16} stroke={1.8} aria-hidden="true" className="text-chip-sky-fg" />
        <CardTitle>{t("incidents.ongoing.soFar")}</CardTitle>
        {look && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {t("incidents.ongoing.soFarAt", { at: utcTime(look.at, true) })}
          </span>
        )}
      </div>
      {look ? (
        <>
          <p className="m-0 text-sm leading-relaxed">{look.verdict}</p>
          <p className="m-0 text-[13px] text-muted-foreground">{t("incidents.ongoing.fullAnalysis")}</p>
        </>
      ) : (
        <p className="m-0 text-sm leading-relaxed text-muted-foreground">{t("incidents.ongoing.noFirstLook")}</p>
      )}
    </Card>
  );
}

const tileTones: Record<CheckTone, { tile: string; title: string }> = {
  bad: { tile: "bg-chip-red-bg", title: "text-chip-red-fg" },
  warn: { tile: "bg-chip-amber-bg", title: "text-chip-amber-fg" },
  good: { tile: "bg-chip-green-bg", title: "text-chip-green-fg" },
  neutral: { tile: "bg-raised", title: "text-ink-strong" },
};

export function OutsideChecks({ incident }: { incident: Incident }) {
  const cards = outsideCards(latestLook(incident), incident.nodes);
  return (
    <Card className="gap-3">
      <CardTitle>{t("incidents.ongoing.outside")}</CardTitle>
      {cards.length === 0 ? (
        <p className="m-0 text-[13px] text-muted-foreground">{t("incidents.ongoing.outsideEmpty")}</p>
      ) : (
        <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-2.5 p-0">
          {cards.map((card) => (
            <li
              key={card.key}
              data-tone={card.tone}
              className={cn("flex flex-col gap-1 rounded-[10px] px-3.5 py-3", tileTones[card.tone].tile)}
            >
              <span className={cn("text-xs font-semibold", tileTones[card.tone].title)}>{card.title}</span>
              <span className="text-[13px] text-foreground">{card.text}</span>
              {card.detail && <span className={cn("text-[11.5px] text-muted-foreground", card.mono && "font-mono")}>{card.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function BreaksCard({ incident }: { incident: Incident }) {
  const nodes = formatNames(nodeNames(incident));
  return (
    <Card className="gap-2">
      <CardTitle>{t("incidents.ongoing.breaks")}</CardTitle>
      <ul className="m-0 flex list-disc flex-col gap-1.5 pl-[18px] text-[13.5px] leading-normal marker:text-ink-faint">
        <li>{t("incidents.ongoing.breaksServices", { nodes })}</li>
        <li>{t("incidents.ongoing.breaksReach", { nodes })}</li>
        <li>{t("incidents.ongoing.breaksPanel", { nodes })}</li>
      </ul>
    </Card>
  );
}

export function NowCard({ canManage }: { canManage: boolean }) {
  return (
    <Card className="gap-3">
      <CardTitle>{t("incidents.ongoing.todo")}</CardTitle>
      <ol className="m-0 flex list-decimal flex-col gap-2 pl-[18px] text-[13.5px] leading-normal marker:text-muted-foreground">
        <li>{t("incidents.ongoing.todoProvider")}</li>
        <li>{t("incidents.ongoing.todoRestart")}</li>
        {canManage && <li>{t("incidents.ongoing.todoGone")}</li>}
      </ol>
    </Card>
  );
}
