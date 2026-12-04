// The chips an incident shows in the list and on its page: its status
// (ongoing pulses, as something live), its cause and how sure the
// analysis is.

import { Chip, StatusDot } from "@seylo/ui/components/chip";
import { cn } from "@seylo/ui/lib/utils";
import type * as React from "react";
import { t } from "../../i18n/t";
import { causeText, causeTone, type Summary, statusTones } from "./format";

export function StatusChip({ status, className, children }: { status: Summary["status"]; className?: string; children?: React.ReactNode }) {
  return (
    <Chip tone={statusTones[status]} className={className} data-status={status}>
      {status !== "resolved" && <StatusDot status={status === "ongoing" ? "error" : "busy"} pulse />}
      {children ?? t(`incidents.statuses.${status}`)}
    </Chip>
  );
}

/** The cause's chip, or nothing before the analysis named one. */
export function CauseChip({ incident, className }: { incident: Pick<Summary, "cause" | "causeLabel">; className?: string }) {
  const text = causeText(incident);
  if (!text) return null;
  return (
    <Chip tone={causeTone(incident.cause)} className={cn("max-w-full", className)} title={text}>
      <span className="truncate">{text}</span>
    </Chip>
  );
}
